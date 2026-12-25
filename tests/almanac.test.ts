import assert from "node:assert/strict";
import { test } from "node:test";
import { createKernel, definePlugin, type Json } from "#kernel";
import type { LoreEntryView } from "#contracts/lore";
import { model } from "#contracts/model";
import { loadPlugins } from "../cli/plugins.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";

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
  return { game, panel, search, turn };
}

test("unlearned and hidden entries never leak to the player until discovered", async () => {
  const entries: Json = [
    { id: "su", name: "Su Yao", category: "person", about: "Appraiser at the tower.", text: "SECRET_SU_TEXT", image: "w/su.webp" },
    { id: "crypt", name: "Sunken Crypt", category: "place", hidden: true, about: "A flooded vault.", text: "SECRET_CRYPT_TEXT" },
    { id: "narrator-only", name: "Backstage", text: "SECRET_NARRATOR_ONLY" },
    { id: "always-secret", name: "Old Bell", category: "legend", always: true, hidden: true, about: "Rings four times.", text: "SECRET_BELL_TEXT" },
  ];
  const { panel, search, turn } = await setup({ "official.lore": { entries } });

  // Nothing visible before learning, even when searching secret terms.
  assert.deepEqual(await panel(), []);
  assert.deepEqual(await search({ query: "SECRET" }), { total: 0, counts: { person: 0, place: 0, item: 0, legend: 0 }, entries: [] });
  assert.deepEqual(await search({ query: "Crypt" }), { total: 0, counts: { person: 0, place: 0, item: 0, legend: 0 }, entries: [] });

  // Mentioning a hidden entry does not reveal it; mentioning Backstage stays narrator-only.
  const first = await turn("I ask about the Sunken Crypt and Backstage", "Only silence answers.");
  assert.doesNotMatch(first.narrator, /SECRET_CRYPT_TEXT/);
  assert.match(first.narrator, /SECRET_NARRATOR_ONLY/);
  assert.match(first.judge, /- crypt: Sunken Crypt \[place\]/);
  assert.deepEqual(await panel(), []);
  assert.equal((await search({})).total, 0);

  // Unlocking hidden entry via bookkeeper reveals ONLY player-safe about, never narrator text.
  const unlock = await turn("We pry open the grate", "You step into the Sunken Crypt.", {
    name: "lore@1/learn",
    input: { id: "crypt", name: "Sunken Crypt", category: "place" },
  });
  assert.ok(unlock.shows.some((b) => b.type === "text" && b.text === "Almanac: Sunken Crypt"));
  const afterUnlock = await search({});
  assert.equal(afterUnlock.total, 1);
  assert.equal(afterUnlock.entries[0]?.about, "A flooded vault.");
  assert.doesNotMatch(JSON.stringify(afterUnlock) + JSON.stringify(await panel()), /SECRET_/);

  // Narrator now receives Sunken Crypt's text on the next turn (cache-safe newest message).
  const nextTurn = await turn("I look inside", "Cold water laps at the stairs.");
  assert.match(nextTurn.narrator, /Sunken Crypt: SECRET_CRYPT_TEXT/);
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

test("simple person-only worlds keep their exact portrait panel with no extra clutter", async () => {
  const { panel, turn } = await setup({
    "official.lore": {
      entries: [{ id: "ann", name: "Ann", person: true, about: "Bakes bread.", text: "Secret.", image: "w/ann.webp" }],
    },
  });
  await turn("Hello Ann", "She waves.");
  assert.deepEqual(await panel(), [{ type: "card", title: "Ann", text: "Bakes bread.", image: "w/ann.webp", rows: [] }]);
});
