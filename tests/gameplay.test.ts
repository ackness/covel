import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { createKernel, definePlugin, type Game, type Json } from "#kernel";
import { model } from "#contracts/model";
import { currentViews, gamePlugins, loadWorld, officialTexts, worldsFolder } from "../cli/program.ts";
import { modelDemo } from "../plugins/model-demo/index.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";

type Call = { name: string; input: Json };

/** A game whose narrator says what the test tells it to, and whose bookkeeper finds what the test wants. */
async function setup(settings: Record<string, Record<string, Json>>, opening = "It begins.", random = () => 0.5) {
  const asked: { purpose: string; last: string }[] = [];
  let next: { story: string; calls: Call[] } = { story: opening, calls: [] };
  const scripted = definePlugin({ id: "test.model", scope: "host" }).provide(model, {
    async text({ purpose, messages }) {
      asked.push({ purpose, last: messages.at(-1)!.text });
      if (purpose === "suggest") return { model: "test", text: "1. I run\n- I hide\n\n3 coins for you!\nI stay", toolCalls: [], usage: { input: 0, cached: 0, output: 0 } };
      const judge = purpose === "judge";
      // Each event is found once, or a fight that was won would start again right away.
      return { model: "test", text: judge ? "none" : next.story, toolCalls: judge ? next.calls.splice(0) : [], usage: { input: 0, cached: 0, output: 0 } };
    },
  });
  const kernel = createKernel({ plugins: [storageSqlite(":memory:"), scripted, ...gamePlugins], texts: officialTexts, random });
  const first = settings["official.character"] && "official.character";
  const plugins = [...(first ? ["character"] : []), "narrator", "bookkeeper", "sheet", "plot", "items", "journal", "lore", "guide", "checks", "combat"].map((name) => `official.${name}`);
  const all = { "official.sheet": { values: [] }, "official.plot": { points: [] }, "official.lore": { entries: [] }, ...settings };
  const game = await kernel.create({ id: "g", plugins, main: "official.narrator", first, settings: all });
  await game.resume();
  const shown = async (place: string) => (await currentViews(game)).filter((view) => view.place === place).map((view) => game.render(view));
  return {
    game,
    /** Plays one turn and returns what the narrator and the bookkeeper were asked. */
    async turn(text: string, story: string, ...calls: Call[]) {
      next = { story, calls };
      asked.length = 0;
      const result = await game.call("main@1/respond", { text });
      assert.ok(result.ok, JSON.stringify(result));
      const of = (purpose: string) => asked.find((request) => request.purpose === purpose)?.last ?? "";
      return { narrator: of("narrate"), judge: of("judge"), guide: of("suggest") };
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

test("a player says who they are, and only then the story begins", async () => {
  const ask = (id: string, ...options: Json[]) => ({ id, title: id.toUpperCase(), options });
  const questions: Json = [
    ask("origin", { id: "sailor", name: "Sailor", about: "Knows ropes", tell: "Owes Ann money.", items: [{ name: "Knife" }] }, { id: "monk", name: "Monk" }),
    ask("weak", { id: "dark", name: "Afraid of the dark" }),
  ];
  const { game, turn, panel, focus, messages } = await setup({ "official.character": { questions } });
  const choose = (option: string) => game.call("character@1/choose", { option });
  assert.equal(opening(game), "[]");
  assert.match(JSON.stringify(await focus()), /"ORIGIN".*"Knows ropes".*"character@1\/choose"/);
  assert.equal((await choose("dark")).ok, false, "one question after the other");
  assert.ok((await game.call("main@1/respond", { text: "I am Ash" })).ok);
  assert.equal(opening(game), "[]", "nobody gets past the questions by talking");
  await choose("sailor");
  await choose("monk");
  await choose("dark");
  assert.deepEqual(messages(), ["What is your name, and what else should the story know about you? Say it in your own words."]);
  const words = "I am Ash\n- WEAK: Nothing";
  assert.ok((await game.call("main@1/respond", { text: words })).ok);
  assert.match(opening(game), /ORIGIN: Sailor \(Knows ropes\)\. Owes Ann money\.\\n- WEAK: Afraid of the dark\\n- In the player's own words: .{0,2}"I am Ash.*Knife/);
  assert.doesNotMatch(opening(game), /[^\\]\\n- WEAK: Nothing/, "their words cannot pass for a line of the facts");
  assert.deepEqual((await panel())[0], { type: "card", title: "Your character", text: words, rows: [{ name: "ORIGIN", value: "Sailor" }, { name: "WEAK", value: "Afraid of the dark" }] });
  assert.equal((await choose("monk")).ok, false);
  const { narrator, judge, guide } = await turn("I look", "Dark.");
  assert.equal(narrator, "[player] I look", "told once");
  assert.match(judge, /- ORIGIN: Sailor \(Knows ropes\)\n- WEAK: Afraid of the dark/);
  assert.doesNotMatch(judge + guide + JSON.stringify(await panel()), /Owes Ann/);
});

test("questions nobody can answer clearly are refused, and without its turn the plugin stays out of the way", async () => {
  const option = { id: "same", name: "Same" };
  const { game } = await setup({ "official.character": { questions: [{ id: "a", title: "A", options: [option, option] }] } });
  assert.match(JSON.stringify(await game.resume()), /two options have the same id/);
  assert.equal(opening(game), "[]");

  const { start } = await loadWorld(join(worldsFolder, "mistport"), "en");
  const kernel = createKernel({ plugins: [storageSqlite(":memory:"), modelDemo(), ...gamePlugins], texts: officialTexts });
  const late = await kernel.create({ id: "g", ...start, first: undefined });
  await late.resume();
  assert.doesNotMatch(JSON.stringify(await late.views()), /character@1/);
  assert.equal((await late.call("character@1/choose", { option: "local" })).ok, false);
});

/** What the narrator was told so far; right after the setup, the opening. */
const opening = (game: Game) => JSON.stringify(game.steps().flatMap((step) => step.changes).filter(({ plugin, value }) => plugin === "official.narrator" && JSON.stringify(value).includes('"user"')));

test("the bookkeeper also reads the passage before, where a price may have been named", async () => {
  const { turn } = await setup({}, "The way costs one coin.");
  const { judge } = await turn("I pay", "He nods.");
  assert.match(judge, /\[before\]\nThe way costs one coin\.\n\n\[passage\]\n\[player\] I pay\n\n\[narrator\] He nods\.$/);
});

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
  while (JSON.stringify(await focus()).includes("combat@1")) assert.ok((await game.call("combat@1/attack", null)).ok);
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
    { type: "card", title: "The letter (1/2)", rows: [{ name: "Read it", value: "done" }, { name: "Answer it", value: "missed" }] },
  ]);
});

test("points wait for values, and what needs no judgement happens by itself", async () => {
  const points: Json = [
    { id: "flood", if: { tide: ["flood"] }, tell: "The bridge is gone.", cancels: ["cross"] },
    { id: "cross", quest: "Over the river", about: "The other side is safe.", goal: "Cross the bridge", when: "The bridge was crossed." },
    { id: "friend", quest: "Ann", goal: "Win her trust", if: { trust: { min: 7 } } },
    { id: "after", if: { trust: { min: 0 } }, after: ["friend"], tell: "Ann has a plan." },
    { id: "early", if: { trust: { max: 5 } }, tell: "Ann keeps away." },
    { id: "secret", if: { trust: { min: 7 } }, when: "Ann is alone." },
  ];
  const { game, turn, panel, messages } = await setup({ "official.sheet": { values }, "official.plot": { points } });
  assert.match(opening(game), /Ann keeps away\./, "what is due from the start is in the opening");
  const trust = { name: "sheet@1/change", input: { id: "trust", by: 2 } };
  const first = await turn("Hi", "Hi.", trust);
  assert.doesNotMatch(first.judge, /- (secret|flood|friend|early):/, "only words are left to the model");
  assert.deepEqual(messages(), ["Goal reached: Win her trust"], "the change of a hidden value stays hidden");
  const { narrator, judge } = await turn("I wait", "The water!", { name: "sheet@1/move", input: { id: "tide", to: "flood" } });
  assert.match(narrator, /Ann has a plan\./);
  assert.match(judge, /- secret: Ann is alone\./);
  assert.deepEqual(messages(), ["Tide: flood", "Goal missed: Cross the bridge"]);
  assert.match((await turn("I look", "Water.")).narrator, /The bridge is gone\./);
  assert.deepEqual((await panel()).slice(1), [
    { type: "card", title: "Over the river (0/1)", text: "The other side is safe.", rows: [{ name: "Cross the bridge", value: "missed" }] },
    { type: "card", title: "Ann (1/1)", rows: [{ name: "Win her trust", value: "done" }] },
  ]);
});

test("the player takes on quests in the story, once, and can lose them", async () => {
  const { turn, panel, messages } = await setup({});
  const begin = { name: "plot@1/begin", input: { quest: "Medicine", about: "Ge is ill.", goals: ["Find herbs", "Bring them to Ge"] } };
  await turn("I will help", "He thanks you.", begin, begin);
  assert.deepEqual(messages(), ["New quest: Medicine"]);
  const { judge } = await turn("Where?", "In the hills.");
  const [herbs, bring] = [...judge.matchAll(/- (goal-\w+): /g)].map((match) => match[1]!);
  assert.match(judge, /- Medicine\n[^]*: Find herbs/);
  await turn("I pick them", "You have them.", { name: "plot@1/happened", input: { id: herbs! } });
  await turn("I drop them", "Ge is dead.", { name: "plot@1/lost", input: { id: bring! } });
  assert.deepEqual(messages(), ["Goal missed: Bring them to Ge"]);
  assert.deepEqual(await panel(), [
    { type: "card", title: "Medicine (1/2)", text: "Ge is ill.", rows: [{ name: "Find herbs", value: "done" }, { name: "Bring them to Ge", value: "missed" }] },
  ]);
});

test("suggestions know only what the player sees, and wait while there is a fight", async () => {
  const { turn, focus } = await setup({ "official.sheet": { values }, "official.plot": { points: [{ id: "x", when: "A secret." }] } });
  const { guide } = await turn("I look", "A door.");
  assert.match(guide, /Health.*\[passage\]\n\[player\] I look\n\n\[narrator\] A door\.$/s);
  assert.doesNotMatch(guide, /Trust|secret/);
  const option = (text: string) => ({ label: text, call: "main@1/respond", input: { text } });
  assert.deepEqual(await focus(), [{ type: "choices", options: ["I run", "I hide", "3 coins for you!"].map(option) }]);
  await turn("I open it", "A wolf!", { name: "combat@1/start", input: { enemy: "Wolf", hp: 8, attack: 3 } });
  const fight = JSON.stringify(await focus());
  assert.match(fight, /combat@1\/attack/);
  assert.doesNotMatch(fight, /I hide/);
});

test("belongings pile up, run out and are told when they change", async () => {
  const start: Json = [{ name: "Coin", count: 5 }];
  const { game, turn, panel, messages } = await setup({ "official.items": { start } });
  assert.match(opening(game), /carries: Coin x5/, "the opening knows them");
  const gain = (name: string, count?: number) => ({ name: "items@1/gain", input: { name, about: "Dry", ...(count && { count }) } });
  const lose = (id: string, count?: number) => ({ name: "items@1/lose", input: { id, ...(count && { count }) } });
  assert.equal((await turn("I pay", "Here is rope.", lose("item-1", 3), gain("item-1"), gain("Rope"), gain(" rope ", 2), lose("sword"))).narrator, "[player] I pay");
  assert.deepEqual(messages(), ["No longer yours: Coin ×3", "Received: Coin", "Received: Rope", "Received: Rope ×2"]);
  const { narrator, judge } = await turn("I pay again", "Gone.", lose("item-1", 9));
  assert.match(narrator, /carries: Coin x3 \(Dry\); Rope x3 \(Dry\)$/);
  const rope = /item-1: Coin x3 \(Dry\)\n- (item-\w+): Rope x3 \(Dry\)/.exec(judge)![1]!;
  assert.deepEqual(messages(), ["No longer yours: Coin ×3"], "nobody loses more than they have");
  assert.deepEqual(await panel(), [{ type: "card", title: "Belongings", rows: [{ name: "Rope ×3", value: "Dry" }] }]);
  await turn("I drop the rope", "Splash.", lose(rope, 3));
  assert.deepEqual(await panel(), []);
  assert.match((await turn("And now?", "Quiet.")).narrator, /carries: nothing$/);
  assert.equal((await turn("Still?", "Quiet.")).narrator, "[player] Still?", "told once");
});

test("dice decide once what the player tries, and the narrator tells how it went", async () => {
  const dice: number[] = [];
  const { game, turn, focus } = await setup({}, undefined, () => (dice.shift() ?? 11) / 20 - 0.01);
  assert.match(opening(game), /Dice: when/, "the rules are told at the start");
  const attempt = (input: Json) => ({ name: "check@1/attempt", input });
  const roll = async (input: Json, ...next: number[]) => {
    dice.push(...next);
    const before = game.steps().length;
    await turn("I try", "You reach for it.", attempt(input), attempt(input));
    const [told, after, ...more] = game.steps().slice(before);
    assert.deepEqual([told!.shows.length, more], [2, []], "one roll for one try");
    const card = game.render(told!.shows[1]!);
    assert.ok(card.type === "card");
    return { title: card.title, rows: card.rows.map(({ name, value }) => `${name} ${value}`), told: after!.call.input };
  };
  assert.deepEqual(await roll({ what: "climb", difficulty: "normal" }), {
    title: "Check: climb",
    rows: ["Normal needs 11", "Rolled 11 Success"],
    told: { data: { reason: "check", tried: "climb", outcome: "success" } },
  });
  assert.deepEqual((await roll({ what: "climb", difficulty: "hard", helps: "Rope" }, 2, 12)).rows, ["Hard needs 15", "Helps: Rope the higher die counts", "Rolled 2 / 12 Success at a cost"]);
  assert.deepEqual((await roll({ what: "climb", difficulty: "normal", helps: " ", hinders: "Wound" }, 20, 7)).rows, ["Normal needs 11", "Hinders: Wound the lower die counts", "Rolled 20 / 7 Failure"]);
  assert.deepEqual((await roll({ what: "climb", difficulty: "easy", helps: "Rope", hinders: "Wound" })).rows, ["Easy needs 7", "Helps: Rope ", "Hinders: Wound ", "Rolled 11 Success"]);
  await turn("I climb and hit it", "A wolf!", attempt({ what: "climb", difficulty: "easy" }), { name: "combat@1/start", input: { enemy: "Wolf", hp: 8, attack: 3 } });
  assert.doesNotMatch(JSON.stringify(await focus()), /Wolf/, "what waits to be told is not lost to a fight");
});

test("notes are kept once", async () => {
  const { turn, panel } = await setup({});
  const note = { name: "journal@1/note", input: { text: "Ann lied." } };
  await turn("Why?", "She lies.", note);
  assert.match((await turn("Why?", "She lies.", note)).judge, /Already in the notes:\n- Ann lied\./);
  assert.deepEqual(await panel(), [{ type: "card", title: "Notes", text: "Ann lied.", rows: [] }]);
});
