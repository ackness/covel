import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createKernel, definePlugin, type Json } from "#kernel";
import type { LoreEntryView } from "#contracts/lore";
import { model } from "#contracts/model";
import { checkPack } from "../cli/check.ts";
import { findPacks } from "../cli/packs.ts";
import { loadPlugins } from "../cli/plugins.ts";
import { createProgram, restore, save } from "../cli/program.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";
import { cleanup } from "./cleanup.ts";

const { plugins: gamePlugins, texts: officialTexts } = await loadPlugins();

type Call = { name: string; input: Json };
type SearchResult = { total: number; counts: Record<"person" | "place" | "item" | "legend", number>; entries: LoreEntryView[] };

async function setup(settings: Record<string, Record<string, Json>>, without: string[] = []) {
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
  const plugins = ["narrator", "bookkeeper", "lore"].map((n) => `official.${n}`).filter((id) => !without.includes(id));
  const allSettings = Object.fromEntries(Object.entries({ "official.lore": { entries: [] }, ...settings }).filter(([id]) => plugins.includes(id)));
  const kernel = createKernel({ plugins: [storageSqlite(":memory:"), scripted, ...gamePlugins], texts: officialTexts, random: () => 0.5 });
  const game = await kernel.create({ id: "g", plugins, main: "official.narrator", settings: allSettings });
  await game.resume();
  const opening = asked.find((r) => r.purpose === "narrate")?.last ?? "";
  const panel = async (language = "en") =>
    (await game.views()).filter((v) => v.place === "panel" && v.plugin === "official.lore").map((v) => game.render(v, language));
  const search = async (input: Json = {}): Promise<SearchResult> => {
    const res = await game.call("lore@1/search", input);
    assert.ok(res.ok, JSON.stringify(res));
    return res.value as SearchResult;
  };
  const turn = async (text: string, story: string, ...calls: Call[]) => {
    next = { story, calls };
    asked.length = 0;
    const res = await game.call("main@1/respond", { text });
    assert.ok(res.ok, JSON.stringify(res));
    return {
      narrator: asked.find((r) => r.purpose === "narrate")?.last ?? "",
      judge: asked.find((r) => r.purpose === "judge")?.last ?? "",
      shows: game.steps().at(-1)!.shows.map((s) => game.render(s)),
    };
  };
  return { game, opening, panel, search, turn };
}

test("unlearned and hidden entries never leak to the player until discovered", async () => {
  const entries: Json = [
    { id: "su", name: "Su Yao", category: "person", about: "Appraiser at the tower.", text: "SECRET_SU_TEXT", image: "w/su.webp" },
    { id: "crypt", name: "Sunken Crypt", category: "place", hidden: true, about: "A flooded vault.", text: "SECRET_CRYPT_TEXT" },
    { id: "narrator-only", name: "Backstage", text: "SECRET_NARRATOR_ONLY" },
    { id: "always-open", name: "Harbor Tide", always: true, text: "VISIBLE_ALWAYS_TEXT" },
    { id: "always-secret", name: "Old Bell", category: "legend", always: true, hidden: true, about: "Rings four times.", text: "SECRET_BELL_TEXT" },
  ];
  const { opening, panel, search, turn } = await setup({ "official.lore": { entries } });

  // Opening narrate prompt receives non-hidden always entries, NEVER hidden entries (even with always: true).
  assert.match(opening, /Harbor Tide: VISIBLE_ALWAYS_TEXT/);
  assert.doesNotMatch(opening, /SECRET_BELL_TEXT|SECRET_CRYPT_TEXT/);

  // Nothing visible before learning, even when searching secret terms.
  assert.deepEqual(await panel(), []);
  assert.deepEqual(await search({ query: "SECRET" }), { total: 0, counts: { person: 0, place: 0, item: 0, legend: 0 }, entries: [] });
  assert.deepEqual(await search({ query: "Crypt" }), { total: 0, counts: { person: 0, place: 0, item: 0, legend: 0 }, entries: [] });

  // Mentioning hidden entries (including hidden + always) does not reveal them; mentioning Backstage stays narrator-only.
  const first = await turn("I ask about the Sunken Crypt, the Old Bell, and Backstage", "Only silence answers.");
  assert.doesNotMatch(first.narrator, /SECRET_CRYPT_TEXT|SECRET_BELL_TEXT/);
  assert.match(first.narrator, /SECRET_NARRATOR_ONLY/);
  assert.match(first.judge, /- crypt: Sunken Crypt \[place\]/);
  assert.match(first.judge, /- always-secret: Old Bell \[legend\]/);
  assert.deepEqual(await panel(), []);
  assert.equal((await search({})).total, 0);

  // Unlocking hidden entries via bookkeeper reveals ONLY player-safe about, never narrator text.
  const unlock = await turn(
    "We pry open the grate",
    "You step into the Sunken Crypt and hear the Old Bell.",
    { name: "lore@1/learn", input: { id: "crypt", name: "Sunken Crypt", category: "place" } },
    { name: "lore@1/learn", input: { id: "always-secret", name: "Old Bell", category: "legend" } },
  );
  assert.ok(unlock.shows.some((b) => b.type === "text" && b.text === "Almanac: Sunken Crypt"));
  assert.ok(unlock.shows.some((b) => b.type === "text" && b.text === "Almanac: Old Bell"));
  const afterUnlock = await search({});
  assert.equal(afterUnlock.total, 2);
  assert.equal(afterUnlock.entries.find((e) => e.id === "crypt")?.about, "A flooded vault.");
  assert.equal(afterUnlock.entries.find((e) => e.id === "always-secret")?.about, "Rings four times.");
  assert.doesNotMatch(JSON.stringify(afterUnlock) + JSON.stringify(await panel()), /SECRET_/);

  // Narrator now receives both unlocked entries' text on the next turn (cache-safe newest message).
  const nextTurn = await turn("I look inside", "Cold water laps at the stairs.");
  assert.match(nextTurn.narrator, /Sunken Crypt: SECRET_CRYPT_TEXT/);
  assert.match(nextTurn.narrator, /Old Bell: SECRET_BELL_TEXT/);
});

test("bookkeeper discovers all four categories, deduplicates updates, and supports search", async () => {
  const { game, panel, search, turn } = await setup({
    "official.lore": {
      entries: [{ id: "su", name: "Su", person: true, about: "Appraiser.", text: "Hidden truth.", image: "w/su.webp" }],
    },
  });

  // Discover person (by mention), place, item, and legend (by bookkeeper).
  await turn(
    "I meet Su at Lantern Wharf",
    "Su shows you a Tide Compass and speaks of the Ten-Year Ebb.",
    { name: "lore@1/learn", input: { name: "Lantern Wharf", category: "place", about: "Collapsed dock used by smugglers.", keys: ["Old Wharf"] } },
    { name: "lore@1/learn", input: { name: "Tide Compass", category: "item", about: "Points toward deep relics." } },
    { name: "lore@1/learn", input: { name: "Ten-Year Ebb", category: "legend", about: "The sea draws back past the ninetieth step." } },
  );

  const all = await search({});
  assert.equal(all.total, 4);
  assert.deepEqual(all.counts, { person: 1, place: 1, item: 1, legend: 1 });

  // Deduplication: updating by alias appends note once and ignores exact repeat.
  const upd = await turn("What else about Old Wharf?", "Salt Fangs watch it.",
    { name: "lore@1/learn", input: { name: "old wharf", category: "place", about: "Watched by the Salt Fangs." } },
    { name: "lore@1/learn", input: { name: "Lantern Wharf", category: "place", about: "Watched by the Salt Fangs." } },
  );
  assert.equal(upd.shows.filter((b) => b.type === "text" && b.text === "Almanac updated: Lantern Wharf").length, 1);
  const wharf = (await search({ query: "Salt Fangs" })).entries;
  assert.equal(wharf.length, 1);
  assert.equal(wharf[0]?.about, "Collapsed dock used by smugglers. Watched by the Salt Fangs.");

  // Category search and localized panels (en, zh, ja).
  assert.deepEqual((await search({ category: "item" })).entries.map((e) => e.name), ["Tide Compass"]);
  assert.deepEqual((await search({ category: "legend", query: "ninetieth" })).entries.map((e) => e.name), ["Ten-Year Ebb"]);
  assert.deepEqual((await search({ category: "item", query: "ninetieth" })).entries, []);

  const enPanel = await panel("en");
  assert.ok(enPanel.some((b) => b.type === "card" && b.title === "Su" && b.image === "w/su.webp"));
  assert.ok(enPanel.some((b) => b.type === "card" && b.title === "Places (1)"));
  assert.ok(enPanel.some((b) => b.type === "card" && b.title === "Items (1)"));
  assert.ok(enPanel.some((b) => b.type === "card" && b.title === "Legends (1)"));
  assert.ok((await panel("zh")).some((b) => b.type === "card" && b.title === "地点（1）"));
  assert.ok((await panel("ja")).some((b) => b.type === "card" && b.title === "場所 (1)"));

  // Disabling official.lore removes the tab and lets the game continue cleanly.
  assert.ok((await game.call("kernel@1/change", { off: ["official.lore"] })).ok);
  assert.deepEqual(await panel(), []);
  assert.match((await turn("I walk on", "Quiet fog.")).narrator, /No longer true:/);
});

test("panel category and query filters show only non-empty categories and never leak secrets", async () => {
  const { game, panel, turn } = await setup({
    "official.lore": {
      entries: [
        { id: "vault", name: "Secret Vault", category: "place", hidden: true, about: "Locked beneath the pier.", text: "HIDDEN_VAULT_SECRET" },
      ],
    },
  });

  await turn(
    "I explore the harbor",
    "You find the Bone Arch and hear of the Tide Bell.",
    { name: "lore@1/learn", input: { name: "Bone Arch", category: "place", about: "Megalith uncovered at ebb." } },
    { name: "lore@1/learn", input: { name: "Tide Bell", category: "legend", about: "Strikes four times before deep ebb." } },
  );

  // Filter form lists ONLY non-empty categories (plus All) and exposes keyword query.
  const initial = await panel("en");
  const initialForm = initial.find((b) => b.type === "form");
  assert.ok(initialForm && initialForm.type === "form" && initialForm.inline && initialForm.call === "lore@1/filter");
  const catField = initialForm.fields.find((f) => f.name === "category");
  assert.ok(catField && catField.kind === "select");
  assert.deepEqual(catField.options.map((o) => o.label), ["All (2)", "Places (1)", "Legends (1)"]);
  assert.ok(initialForm.fields.some((f) => f.name === "query" && f.kind === "text"));

  // Filter to Places only, and confirm empty-string category "" normalizes cleanly to null (All).
  assert.ok((await game.call("lore@1/filter", { category: "place", query: "" })).ok);
  const placesOnly = await panel("en");
  assert.deepEqual(placesOnly.filter((b) => b.type === "card").map((b) => b.title), ["Places (1)"]);
  const filteredForm = placesOnly.find((b) => b.type === "form");
  assert.ok(filteredForm && filteredForm.type === "form");
  assert.equal(filteredForm.fields.find((f) => f.name === "category")?.value, "place");
  assert.ok((await game.call("lore@1/filter", { category: "", query: "" })).ok);
  assert.deepEqual((await panel("en")).filter((b) => b.type === "card").map((b) => b.title), ["Places (1)", "Legends (1)"]);
  assert.ok((await game.call("lore@1/filter", { category: "place", query: null })).ok);

  // No-op filter stores no extra step.
  const beforeNoop = game.steps().length;
  assert.ok((await game.call("lore@1/filter", { category: "place", query: null })).ok);
  assert.equal(game.steps().length, beforeNoop);

  // Keyword query matching hidden entry returns No matching entries (never leaks).
  assert.ok((await game.call("lore@1/filter", { category: null, query: "Vault" })).ok);
  const emptySearch = await panel("en");
  assert.deepEqual(emptySearch.filter((b) => b.type === "card"), [{ type: "card", title: "Search: Vault", text: "No matching entries.", rows: [] }]);

  // Keyword query matching a learned entry shows it, and clearing restores all categories.
  assert.ok((await game.call("lore@1/filter", { category: null, query: "Megalith" })).ok);
  const hit = await panel("en");
  assert.deepEqual(hit.filter((b) => b.type === "card"), [{ type: "card", title: "Search: Megalith", rows: [{ name: "Bone Arch", value: "Megalith uncovered at ebb." }] }]);

  assert.ok((await game.call("lore@1/filter", { category: null, query: null })).ok);
  assert.deepEqual((await panel("en")).filter((b) => b.type === "card").map((b) => b.title), ["Places (1)", "Legends (1)"]);
});

test("almanac survives undo, restart, second route, save/restore, pack check and CLI", async (t) => {
  const clean = cleanup(t);
  const dir = await mkdtemp(join(tmpdir(), "covel-b4-"));
  clean.dir(dir);
  const packsDir = join(dir, "packs");
  const worldDir = join(packsDir, "chronicle");
  await mkdir(worldDir, { recursive: true });
  const gamesDb = join(dir, "games.db");

  await writeFile(join(worldDir, "world.json"), JSON.stringify({
    title: { en: "Chronicle", zh: "编年史" },
    main: "official.narrator",
    plugins: ["official.narrator", "official.lore"],
    settings: {
      "official.narrator": { world: { file: { en: "en.md", zh: "zh.md" } } },
      "official.lore": { entries: { file: { en: "lore.en.json", zh: "lore.zh.json" } } },
    },
  }));
  await writeFile(join(worldDir, "en.md"), "You stand at Lantern Pier beside the Old Bell.");
  await writeFile(join(worldDir, "zh.md"), "你站在灯塔栈桥旁，听着古钟回响。");
  await writeFile(join(worldDir, "lore.en.json"), JSON.stringify([
    { id: "pier", name: "Lantern Pier", category: "place", about: "Timber dock in the fog.", text: "Pier lore." },
    { id: "bell", name: "Old Bell", category: "legend", about: "Rings at ebb.", text: "Bell lore." },
    { id: "vault", name: "Secret Vault", category: "place", hidden: true, about: "Flooded crypt.", text: "Vault secret." },
  ]));
  await writeFile(join(worldDir, "lore.zh.json"), JSON.stringify([
    { id: "pier", name: "灯塔栈桥", category: "place", about: "雾中的木制栈桥。", text: "栈桥设定。" },
    { id: "bell", name: "古钟", category: "legend", about: "退潮时鸣响。", text: "古钟设定。" },
    { id: "vault", name: "密室", category: "place", hidden: true, about: "被水淹没的密室。", text: "密室秘密。" },
  ]));

  // Bilingual pack check passes.
  const checked = await checkPack(findPacks({ packs: packsDir }), worldDir, gamesDb);
  assert.deepEqual(checked.problems, []);

  // CLI plays Chronicle: mention both entries, then submit filter form (/form 1 category=place).
  const cli = spawnSync(
    process.execPath,
    ["cli/play.ts", "--demo", "--packs", packsDir, "--games", gamesDb, "--world", "chronicle", "--game", "c1", "--language", "en"],
    { input: "I walk from Lantern Pier to the Old Bell\n/form 1 category=place\n/quit\n", encoding: "utf8" },
  );
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /\[Places \(1\)\]/);
  assert.match(cli.stdout, /\[F1\] category\([^)]+\)=place\{[^}]*place:[^}]*\} query\([^)]+\)="" -> Filter/);
  assert.doesNotMatch(cli.stdout, /Secret Vault|Vault secret/);

  // Reopen after restart: filter state persists, undo reverts filter, second route branches cleanly.
  const prog1 = await createProgram({ packs: packsDir, games: gamesDb });
  clean.add(() => prog1.close());
  const reopened = await prog1.kernel.open("c1");
  const filteredSeq = reopened.steps().at(-1)!.seq;
  assert.deepEqual((await reopened.views()).filter((v) => v.plugin === "official.lore" && v.block.type === "card").map((v) => reopened.render(v)), [
    { type: "card", title: "Places (1)", rows: [{ name: "Lantern Pier", value: "Timber dock in the fog." }] },
  ]);

  assert.ok((await reopened.call("kernel@1/undo", null)).ok);
  const unfilteredSeq = reopened.steps().at(-1)!.seq;
  assert.equal((await reopened.views()).filter((v) => v.plugin === "official.lore" && v.block.type === "card").length, 2);

  // Branch 2: filter to Legends instead.
  assert.ok((await reopened.call("lore@1/filter", { category: "legend", query: null })).ok);
  assert.deepEqual((await reopened.views()).filter((v) => v.plugin === "official.lore" && v.block.type === "card").map((v) => reopened.render(v)), [
    { type: "card", title: "Legends (1)", rows: [{ name: "Old Bell", value: "Rings at ebb." }] },
  ]);

  // Switch back to Branch 1 (Places filter), save and restore.
  assert.ok((await reopened.call("kernel@1/goto", { step: filteredSeq })).ok);
  assert.ok(filteredSeq !== unfilteredSeq);
  const exported = await save(prog1.kernel, "c1");
  const prog2 = await createProgram({ packs: packsDir, games: gamesDb });
  clean.add(() => prog2.close());
  const restored = await restore(prog2.kernel, prog2.packs, exported);
  assert.deepEqual((await restored.views()).filter((v) => v.plugin === "official.lore" && v.block.type === "card").map((v) => restored.render(v)), [
    { type: "card", title: "Places (1)", rows: [{ name: "Lantern Pier", value: "Timber dock in the fog." }] },
  ]);
});

test("simple person-only worlds keep their exact portrait panel with no extra clutter", async () => {
  const { panel, turn } = await setup({
    "official.lore": {
      entries: [{ id: "ann", name: "Ann", person: true, about: "Bakes bread.", text: "Secret.", image: "w/ann.webp" }],
    },
  });
  await turn("Hello Ann", "She waves.");
  assert.deepEqual(await panel(), [{ type: "card", title: "Ann", text: "Bakes bread.", image: "w/ann.webp", rows: [] }]);
});

test("hidden lore requires exact id and category, alias matching is category-scoped and refuses ambiguity, and >100 entries chunk cleanly", async () => {
  const { game, panel, search, turn } = await setup({
    "official.lore": {
      entries: [
        { id: "vault", name: "The Vault", category: "place", hidden: true, keys: ["Bank"], about: "Hidden bank vault.", text: "VAULT_SECRET" },
        { id: "dock-a", name: "North Pier", category: "place", keys: ["Old Dock"], about: "North berth.", text: "North pier text." },
        { id: "dock-b", name: "South Pier", category: "place", keys: ["Old Dock"], about: "South berth.", text: "South pier text." },
      ],
    },
  });

  // 1. Learning person "Bank" must NOT unlock hidden place "The Vault" (nor mix descriptions or leak narrator text).
  const t1 = await turn("I meet Bank", "A teller waves.", {
    name: "lore@1/learn",
    input: { name: "Bank", category: "person", about: "Harbor teller." },
  });
  assert.ok(t1.shows.some((b) => b.type === "text" && b.text === "Almanac: Bank"));
  assert.equal((await search({ category: "place" })).entries.length, 0);
  const bankPerson = (await search({ category: "person" })).entries;
  assert.equal(bankPerson.length, 1);
  assert.equal(bankPerson[0]?.about, "Harbor teller.");
  assert.doesNotMatch(JSON.stringify(await search({})) + JSON.stringify(await panel()), /The Vault|Hidden bank vault/);

  // 2. Learning place "Bank" without explicit id, wrong id, or wrong category still refuses to unlock hidden "The Vault".
  const t2 = await turn(
    "I check a bank",
    "Ordinary counting house.",
    { name: "lore@1/learn", input: { id: "wrong-id", name: "The Vault", category: "place", about: "Guess." } },
    { name: "lore@1/learn", input: { id: "vault", name: "The Vault", category: "person" } },
    { name: "lore@1/learn", input: { name: "Bank", category: "place", about: "Counting house." } },
    { name: "lore@1/learn", input: { name: "Old Dock", category: "place", about: "Ambiguous update." } },
  );
  assert.doesNotMatch(t2.narrator, /VAULT_SECRET/);
  assert.equal((await search({ query: "Vault" })).entries.length, 0);
  // Ambiguous alias "Old Dock" matched neither North Pier nor South Pier.
  assert.equal((await search({ query: "Ambiguous" })).entries.length, 0);

  // 3. Exact id + matching category unlocks hidden "The Vault".
  await turn("We crack the vault", "The iron door swings wide.", {
    name: "lore@1/learn",
    input: { id: "vault", name: "The Vault", category: "place" },
  });
  assert.equal((await search({ query: "Vault" })).entries.length, 1);

  // 4. Learning 101 places chunks both category cards and search result cards cleanly at 100 rows.
  const calls100 = Array.from({ length: 98 }, (_, i) => ({
    name: "lore@1/learn",
    input: { name: `Berth ${i + 1}`, category: "place", about: `Harbor berth ${i + 1}.` },
  }));
  await turn("I map the berths", "You sketch 98 berths.", ...calls100);
  // Existing 2 places (Bank + The Vault) + 98 = 100 places -> single Places card of 100 rows.
  const placeCards100 = (await panel("en")).filter((b) => b.type === "card" && b.title.startsWith("Places"));
  assert.equal(placeCards100.length, 1);
  assert.equal(placeCards100[0]!.type === "card" ? placeCards100[0]!.rows.length : 0, 100);

  // Adding the 101st place splits into [100, 1] without throwing in game.views().
  await turn("One more berth", "You mark berth 99.", {
    name: "lore@1/learn",
    input: { name: "Berth 99", category: "place", about: "Harbor berth 99." },
  });
  const placeCards101 = (await panel("en")).filter((b) => b.type === "card" && b.title.startsWith("Places"));
  assert.deepEqual(
    placeCards101.map((b) => (b.type === "card" ? b.rows.length : 0)),
    [100, 1],
  );
  // Search filter with 101 matches also chunks cleanly into [100, 1].
  assert.ok((await game.call("lore@1/filter", { category: null, query: "e" })).ok);
  const searchCards = (await panel("en")).filter((b) => b.type === "card");
  assert.ok(searchCards.length >= 2 && searchCards.every((b) => b.type === "card" && b.rows.length <= 100));
});

test("dynamic lore entries stay isolated when a hidden preset later reuses the same id", async () => {
  const { game, panel, search, turn } = await setup({ "official.lore": { entries: [] } });
  await turn("I meet Bank", "A harbor clerk nods.", {
    name: "lore@1/learn",
    input: { name: "Bank", category: "person", about: "Clerk" },
  });
  const bankId = (await search({ category: "person" })).entries[0]!.id;

  // Add a hidden place preset with the exact dynamic id returned by search().
  assert.ok(
    (await game.call("kernel@1/change", {
      add: {
        "official.lore": {
          entries: [
            { id: bankId, name: "Vault", category: "place", hidden: true, about: "SECRET-HIDDEN", text: "VAULT_SECRET_TEXT" },
          ],
        },
      },
    })).ok,
  );
  // Search and panel show ONLY dynamic person Bank — never hidden preset Vault or its secret about.
  const allFound = await search({});
  assert.equal(allFound.total, 1);
  assert.deepEqual(allFound.entries.map((e) => ({ name: e.name, category: e.category, about: e.about })), [
    { name: "Bank", category: "person", about: "Clerk" },
  ]);
  assert.doesNotMatch(JSON.stringify(await panel()), /Vault|SECRET-HIDDEN/);

  // Next turn narrator does NOT receive VAULT_SECRET_TEXT from the unlearned hidden preset.
  const next = await turn("I ask around", "Wind rattles the shutters.");
  assert.doesNotMatch(next.narrator, /VAULT_SECRET_TEXT/);
  assert.match(next.narrator, /Bank: Clerk/);

  // Explicitly unlocking Vault by id + place reveals Vault cleanly without losing Bank.
  await turn("We pry open the vault", "The iron seal breaks.", {
    name: "lore@1/learn",
    input: { id: bankId, name: "Vault", category: "place" },
  });
  assert.equal((await search({})).total, 2);
  const afterUnlock = await turn("I peer inside", "Cold stone.");
  assert.match(afterUnlock.narrator, /Vault: VAULT_SECRET_TEXT/);
});

test("lore supports secondaryKeys AND matching, caseSensitive, priority ordering, and tags/rarity search and display", async () => {
  const entries: Json = [
    { id: "sigil", name: "Solar Sigil", keys: ["sigil"], secondaryKeys: ["altar", "obsidian"], category: "item", about: "Warm bronze disc.", text: "SIGIL_LORE", tags: ["relic", "sun"], rarity: "rare" },
    { id: "arc", name: "ARC", caseSensitive: true, category: "legend", about: "Exact-case beacon code.", text: "ARC_LORE", tags: ["signal"] },
    { id: "low", name: "Pebble", keys: ["trigger"], priority: 1, category: "item", about: "Low.", text: "LOW_LORE" },
    { id: "p2", name: "P2", keys: ["trigger"], priority: 20, category: "item", about: "P2.", text: "P2_LORE" },
    { id: "p3", name: "P3", keys: ["trigger"], priority: 50, category: "item", about: "P3.", text: "P3_LORE" },
    { id: "p4", name: "P4", keys: ["trigger"], priority: 30, category: "item", about: "P4.", text: "P4_LORE" },
    { id: "top", name: "Crown", keys: ["trigger"], priority: 100, category: "item", about: "Top.", text: "TOP_LORE" },
  ];
  const { game, panel, search, turn } = await setup({ "official.lore": { entries } });

  // 1. Primary key without secondaryKey AND wrong-case for caseSensitive do NOT trigger.
  const miss = await turn("I see a sigil and an arc in the mist.", "Nothing stirs.");
  assert.doesNotMatch(miss.narrator, /SIGIL_LORE|ARC_LORE/);
  assert.equal((await search({})).total, 0);

  // 2. Primary + secondaryKey AND exact-case ARC both trigger.
  const hit = await turn("I lay the sigil on the obsidian altar while ARC pulses.", "Light flares.");
  assert.match(hit.narrator, /Solar Sigil: SIGIL_LORE/);
  assert.match(hit.narrator, /ARC: ARC_LORE/);

  // 3. Tags and rarity are searchable via search() and lore@1/filter query, and displayed cleanly in rows.
  assert.deepEqual((await search({ query: "relic" })).entries.map((e) => e.id), ["sigil"]);
  assert.deepEqual((await search({ query: "rare" })).entries.map((e) => e.id), ["sigil"]);
  assert.ok((await game.call("lore@1/filter", { category: null, query: "sun" })).ok);
  const filtered = (await panel("en")).find((b) => b.type === "card" && b.title === "Search: sun");
  assert.deepEqual(filtered, {
    type: "card",
    title: "Search: sun",
    rows: [{ name: "Solar Sigil", value: "Warm bronze disc. ([rare] #relic #sun)" }],
  });

  // 4. Priority selects the top 4 entries when 5 match at once and injects highest priority first.
  const burst = await turn("trigger", "Many relics respond.");
  assert.match(burst.narrator, /Crown: TOP_LORE/);
  assert.match(burst.narrator, /P3: P3_LORE/);
  assert.match(burst.narrator, /P4: P4_LORE/);
  assert.match(burst.narrator, /P2: P2_LORE/);
  assert.doesNotMatch(burst.narrator, /LOW_LORE/, "5th lowest-priority entry waits for a later mention");
  assert.ok(burst.narrator.indexOf("Crown: TOP_LORE") < burst.narrator.indexOf("P3: P3_LORE"));
  assert.ok(burst.narrator.indexOf("P3: P3_LORE") < burst.narrator.indexOf("P4: P4_LORE"));
});
