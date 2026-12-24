import assert from "node:assert/strict";
import { test } from "node:test";
import { createKernel, definePlugin, type Json } from "#kernel";
import { model } from "#contracts/model";
import { gamePlugins, officialTexts } from "../cli/program.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";

type Call = { name: string; input: Json };

/** A game whose narrator says what the test tells it to, and whose bookkeeper finds what the test wants. */
async function setup(settings: Record<string, Record<string, Json>>, opening = "It begins.") {
  const asked: { purpose: string; last: string }[] = [];
  let next: { story: string; calls: Call[] } = { story: opening, calls: [] };
  const scripted = definePlugin({ id: "test.model", scope: "host" }).provide(model, {
    async text({ purpose, messages }) {
      asked.push({ purpose, last: messages.at(-1)!.text });
      const judge = purpose === "judge";
      // Each event is found once, or a fight that was won would start again right away.
      return { model: "test", text: judge ? "none" : next.story, toolCalls: judge ? next.calls.splice(0) : [], usage: { input: 0, cached: 0, output: 0 } };
    },
  });
  const kernel = createKernel({ plugins: [storageSqlite(":memory:"), scripted, ...gamePlugins], texts: officialTexts, random: () => 0.5 });
  const plugins = ["narrator", "bookkeeper", "sheet", "plot", "journal", "lore", "combat"].map((name) => `official.${name}`);
  const all = { "official.sheet": { values: [] }, "official.plot": { points: [] }, "official.lore": { entries: [] }, ...settings };
  const game = await kernel.create({ id: "g", plugins, main: plugins[0]!, settings: all });
  await game.resume();
  const shown = async (place: string) => (await game.views()).filter((view) => view.place === place).map((view) => game.render(view));
  return {
    game,
    /** Plays one turn and returns what the narrator and the bookkeeper were asked. */
    async turn(text: string, story: string, ...calls: Call[]) {
      next = { story, calls };
      asked.length = 0;
      const result = await game.call("main@1/respond", { text });
      assert.ok(result.ok, JSON.stringify(result));
      const of = (purpose: string) => asked.find((request) => request.purpose === purpose)?.last ?? "";
      return { narrator: of("narrate"), judge: of("judge") };
    },
    panel: () => shown("panel"),
    focus: () => shown("focus"),
    messages: () => game.steps().at(-1)!.shows.slice(1).map((shown) => game.render(shown)).map((block) => (block.type === "text" ? block.text : "")),
  };
}

const values: Json = [
  { id: "hp", name: "Health", start: 20, min: 0, max: 20, health: true, rule: "Rest." },
  { id: "trust", name: "Trust of Ann", start: 5, min: 0, max: 10, hidden: true, rule: "Kindness." },
  { id: "tide", name: "Tide", stages: ["low", "rising", "flood"], start: 0, forward: true, rule: "Time." },
];

test("a world's numbers and stages keep to their limits, and both models know them", async () => {
  const { turn, panel, messages } = await setup({ "official.sheet": { values } });
  await turn("I rest", "You fall.", { name: "sheet@1/change", input: { id: "hp", by: -50 } }, { name: "sheet@1/change", input: { id: "trust", by: 2 } }, { name: "sheet@1/move", input: { id: "tide", to: "flood" } });
  assert.deepEqual(messages(), ["Health -20", "Tide: flood"], "hidden values change quietly");
  const { narrator, judge } = await turn("I look", "Nothing.", { name: "sheet@1/move", input: { id: "tide", to: "low" } });
  assert.match(narrator, /\[facts\]\nHealth: 0\/20\nTrust of Ann: 7\/10\nTide: flood$/);
  assert.match(judge, /- tide: Tide, now flood \(low > rising > flood\)\. Time\./);
  assert.deepEqual(messages(), [], "a tide that only goes forward does not go back");
  assert.equal((await turn("I wait", "Nothing.")).narrator, "[player] I wait", "known facts are not repeated");
  assert.deepEqual(await panel(), [
    { type: "card", title: "State", rows: [{ name: "Health", value: "0/20", share: 0 }, { name: "Tide", value: "flood" }] },
  ]);
});

test("wounds last beyond a fight", async () => {
  const { game, turn, panel, focus } = await setup({ "official.sheet": { values } });
  const wolf = { name: "combat@1/start", input: { enemy: "Wolf", hp: 8, attack: 3 } };
  await turn("I hit it", "A wolf!", wolf);
  while ((await game.views()).some((view) => view.place === "focus")) assert.ok((await game.call("combat@1/attack", null)).ok);
  const after = JSON.stringify(await panel());
  assert.match(after, /"18\/20"/);
  const hurt = { name: "sheet@1/change", input: { id: "hp", by: -4 } };
  await turn("Another", "A second wolf bites!", wolf, hurt);
  assert.match(JSON.stringify(await focus()), /"name":"You","value":"14\/20"/);
  assert.ok((await game.call("combat@1/attack", null)).ok);
  assert.match(JSON.stringify(await panel()), /"12\/20"/);
});

test("people and places are explained once, when they come up", async () => {
  const entries: Json = [
    { id: "ann", name: "Ann", keys: ["the baker"], text: "Secretly a spy.", about: "Bakes bread.", person: true, image: "w/ann.webp" },
    { id: "mill", name: "Old Mill", text: "It burned." },
  ];
  const { turn, panel } = await setup({ "official.lore": { entries } }, "You see THE BAKER.");
  assert.deepEqual(await panel(), []);
  assert.match((await turn("Hello", "She nods.")).narrator, /Ann: Secretly a spy\.$/);
  assert.equal((await turn("Hello Ann", "She nods.")).narrator, "[player] Hello Ann");
  assert.match((await turn("Where is the old mill?", "There.")).narrator, /Old Mill: It burned\.$/);
  assert.deepEqual(await panel(), [{ type: "card", title: "Ann", text: "Bakes bread.", image: "w/ann.webp", rows: [] }]);
});

test("the plot opens, closes and reveals points in their time", async () => {
  const points: Json = [
    { id: "letter", quest: "The letter", goal: "Read it", when: "The letter was read." },
    { id: "reply", quest: "The letter", goal: "Answer it", when: "An answer was sent.", after: ["letter"] },
    { id: "thief", when: "Night has fallen.", tell: "A thief comes for the letter.", after: ["letter"], cancels: ["reply"] },
  ];
  const { turn, panel, messages } = await setup({ "official.plot": { points } });
  const happened = (id: string) => ({ name: "plot@1/happened", input: { id } });
  assert.doesNotMatch((await turn("Hm", "Hm.", happened("thief"))).judge, /thief|reply/);
  assert.deepEqual(messages(), []);
  await turn("I read", "You read it.", happened("letter"));
  assert.deepEqual(messages(), ["Goal reached: Read it"]);
  const { narrator, judge } = await turn("I sleep", "It is dark.", happened("thief"));
  assert.doesNotMatch(narrator, /thief/, "nobody knows before it is due");
  assert.match(judge, /- thief: Night has fallen\./);
  assert.match((await turn("I wake", "A shadow!", happened("reply"))).narrator, /A thief comes for the letter\./);
  assert.deepEqual(await panel(), [
    { type: "card", title: "The letter", rows: [{ name: "Read it", value: "done" }, { name: "Answer it", value: "missed" }] },
  ]);
});

test("notes are kept once", async () => {
  const { turn, panel } = await setup({});
  const note = { name: "journal@1/note", input: { text: "Ann lied." } };
  await turn("Why?", "She lies.", note);
  assert.match((await turn("Why?", "She lies.", note)).judge, /Already in the notes:\n- Ann lied\./);
  assert.deepEqual(await panel(), [{ type: "card", title: "Notes", text: "Ann lied.", rows: [] }]);
});
