import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { createKernel, definePlugin, every, kernel, main, type Game, type Json } from "#kernel";
import { facts } from "#contracts/facts";
import { model } from "#contracts/model";
import { loadWorld, restore, save } from "../cli/program.ts";
import { loadPlugins } from "../cli/plugins.ts";
import { findPacks, worldsFolder } from "../cli/packs.ts";
import { modelDemo } from "../plugins/model-demo/index.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";

const { plugins: gamePlugins, texts: officialTexts } = await loadPlugins();

type Call = { name: string; input: Json };

/** A game whose narrator says what the test tells it to, and whose bookkeeper finds what the test wants. */
async function setup(settings: Record<string, Record<string, Json>>, opening = "It begins.", random = () => 0.5, correct = (_last: string): Call[] => []) {
  const asked: { purpose: string; last: string }[] = [];
  const proposals: Json[] = [];
  let next: { story: string; calls: Call[] } = { story: opening, calls: [] };
  const scripted = definePlugin({ id: "test.model", scope: "host" }).provide(model, {
    async text({ purpose, messages }) {
      const last = messages.at(-1)!.text;
      asked.push({ purpose, last });
      if (purpose === "author") return { model: "test", text: "", toolCalls: [{ name: "propose", input: proposals.shift()! }], usage: { input: 0, cached: 0, output: 0 } };
      if (purpose === "suggest") return { model: "test", text: "1. I run\n- I hide\n\n3 coins for you!\nI stay", toolCalls: [], usage: { input: 0, cached: 0, output: 0 } };
      const judge = purpose === "judge";
      // Each event is found once, or a fight that was won would start again right away.
      const toolCalls = judge ? (last.includes("\n\n[refused]\n") ? correct(last) : next.calls.splice(0)) : [];
      return { model: "test", text: judge ? "none" : next.story, toolCalls, usage: { input: 0, cached: 0, output: 0 } };
    },
  });
  const kernel = createKernel({ plugins: [storageSqlite(":memory:"), scripted, ...gamePlugins], texts: officialTexts, random });
  const first = settings["official.character"] && "official.character";
  const plugins = [...(first ? ["character"] : []), "narrator", "author", "bookkeeper", "sheet", "plot", "items", "journal", "lore", "guide", "checks", "combat"].map((name) => `official.${name}`);
  const all = { "official.sheet": { values: [] }, "official.plot": { points: [] }, "official.lore": { entries: [] }, ...settings };
  const game = await kernel.create({ id: "g", plugins, main: "official.narrator", first, settings: all });
  await game.resume();
  const shown = async (...places: string[]) => (await game.views()).filter((view) => places.includes(view.place)).map((view) => game.render(view));
  return {
    game, proposals, asked,
    /** Plays one turn and returns what the narrator and the bookkeeper were asked. */
    async turn(text: string, story: string, ...calls: Call[]) {
      next = { story, calls };
      asked.length = 0;
      const result = await game.call("main@1/respond", { text });
      assert.ok(result.ok, JSON.stringify(result));
      const of = (purpose: string) => asked.find((request) => request.purpose === purpose)?.last ?? "";
      return { narrator: of("narrate"), judge: of("judge"), guide: of("suggest") };
    },
    panel: () => shown("status", "panel"),
    focus: () => shown("focus"),
    ideas: () => shown("ideas"),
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
  await assert.rejects(
    setup({ "official.character": { questions: [{ id: "a", title: "A", options: [option, option] }] } }),
    { code: "invalid_input", message: /official\.character.*two options have the same id/ },
  );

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

test("the bookkeeper corrects refused calls once and keeps accepted changes", async () => {
  const gain = (name: string, about = "") => ({ name: "items@1/gain", input: { name, about } });
  let corrections = 0;
  const { turn, messages } = await setup({}, undefined, undefined, (last) => {
    corrections++;
    assert.match(last, /item-\w+: Coin[^]*\[refused\]\n[^]*expected string to have <=120 characters/);
    assert.match(last, /The player has no item-missing/);
    return [gain("Scrap", "A warning"), gain("Other", "x".repeat(121))];
  });
  await turn("I pick them up", "You pocket a coin and a scrap.", gain("Coin"), gain("Scrap", "x".repeat(121)),
    { name: "items@1/lose", input: { id: "item-missing" } });
  assert.equal(corrections, 1);
  assert.deepEqual(messages(), ["Received: Coin", "Received: Scrap"]);
});

test("the bookkeeper tells retry what already succeeded and skips repeated accepted tool calls", async () => {
  const learn = (category: string, name: string, about: string) => ({ name: "lore@1/learn", input: { category, name, about } });
  let sawAcceptedNote = false;
  const { game, turn, messages } = await setup({}, undefined, undefined, (last) => {
    sawAcceptedNote = /\[accepted\]\nAlready applied \(do not repeat\):.*lore@1\/learn.*items@1\/gain/.test(last);
    // Simulate a model that echoes already-accepted lore@1/learn and items@1/gain (with reordered keys) alongside the fixed call.
    return [
      { name: "lore@1/learn", input: { about: "Salt lights the fog.", name: "Beacon", category: "place" } as Record<string, string> },
      { name: "items@1/gain", input: { about: "", name: "Coin" } as Record<string, string> },
      { name: "items@1/gain", input: { name: "Scrap", about: "Short note" } as Record<string, string> },
    ];
  });
  await turn(
    "I inspect the beacon and grab coin and scrap",
    "The Beacon glows; you pocket a coin and a scrap.",
    learn("place", "Beacon", "Salt lights the fog."),
    { name: "items@1/gain", input: { name: "Coin", about: "" } },
    { name: "items@1/gain", input: { name: "Scrap", about: "x".repeat(121) } },
  );
  assert.equal(sawAcceptedNote, true);
  assert.deepEqual(messages(), ["Almanac: Beacon", "Received: Coin", "Received: Scrap"]);
  const bag = await game.call("items@1/list", null);
  assert.equal(bag.ok, true);
  assert.equal((bag.value as { name: string; count: number }[]).find((i) => i.name === "Coin")?.count, 1);
});

test("a world's numbers and stages keep to their limits, and both models know them", async () => {
  const { turn, panel, messages } = await setup({ "official.sheet": { values } });
  await turn("I rest", "You fall.", { name: "sheet@1/change", input: { id: "hp", by: -50 } }, { name: "sheet@1/change", input: { id: "trust", by: 2 } }, { name: "sheet@1/move", input: { id: "tide", to: "flood" } });
  assert.deepEqual(messages(), ["Health -20", "Tide: flood"], "hidden values change quietly");
  const { narrator, judge } = await turn("I look", "Nothing.", { name: "sheet@1/move", input: { id: "tide", to: "low" } });
  assert.match(narrator, /\[facts\]\nHealth: 0\/20\nTrust of Ann: 7\/10\nTide: flood$/);
  assert.match(judge, /- tide: Tide \(low > rising > flood\)\. Time\.\n\nCurrent values by id:[^]*- tide: flood/);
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

test("only a confirmed proposal reaches the narrator, until undo", async () => {
  const { game, proposals, asked, turn } = await setup({ "official.lore": { entries: [{ id: "ada", name: "Ada", text: "Private." }] } });
  const seen = game.steps().at(-1)!.seq;
  const propose = () => game.call("propose@1/propose", { text: "Ann is secretly a spy." }, undefined, seen);
  for (const bad of [{ on: ["test.x"] }, { off: ["official.plot"] }, { set: { "official.lore": { x: 1 } } }, { add: { "official.items": { start: ["gold"] } } }] as Json[]) {
    proposals.push(bad, bad);
    assert.equal((await propose()).ok, false);
    assert.equal(proposals.length, 0);
  }
  proposals.push({ add: { "official.plot": { points: [{ goal: "Spy" }] } } },
    { add: { "official.lore": { entries: [{ id: "ada", name: "Ann", text: "A spy.", person: true }] } } });
  const result = await propose();
  assert.ok(result.ok, JSON.stringify(result));
  const requests = asked.filter((r) => r.purpose === "author");
  assert.equal(requests.length, 10);
  proposals.push({ note: "No gold." });
  assert.deepEqual(await propose(), { ok: true, value: { add: {}, on: [], off: [], note: "No gold." } });
  assert.match(requests[0]!.last, /Ada/);
  assert.doesNotMatch(requests[0]!.last, /Private/);
  assert.match(requests.at(-1)!.last, /quest and goal/);
  assert.equal(game.steps().at(-1)!.seq, seen);
  assert.equal(game.canUndo(), false);
  assert.match(JSON.stringify(result.value), /"id":"\w+-\w{4}"/);
  assert.ok((await game.call("kernel@1/change", result.value, "confirm", seen)).ok);
  assert.match((await turn("Ann?", "Here.")).narrator, /Ann: A spy/);
  for (let i = 0; i < 2; i++) assert.ok((await game.call("kernel@1/undo", null)).ok);
  assert.doesNotMatch((await turn("Ann?", "Who?")).narrator, /spy/);
});

test("lore added during play can be known without being mentioned or met", async () => {
  const { game, turn, panel } = await setup({});
  const entries = [{ id: "rain", name: "Rain", text: "It has rained for a week.", always: true, person: true }];
  assert.ok((await game.call("kernel@1/change", { add: { "official.lore": { entries } } })).ok);
  assert.match((await turn("I look", "You look.")).narrator, /Rain: It has rained for a week\.$/);
  assert.deepEqual(await panel(), []);
  assert.equal((await turn("Who is Rain?", "She nods.")).narrator, "[player] Who is Rain?");
  assert.match(JSON.stringify(await panel()), /Rain/);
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
  assert.equal((await turn("I wait", "Quiet.")).narrator, "[player] I wait");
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
  assert.deepEqual((await panel()).filter((b) => b.type === "card").slice(1), [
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
  const { turn, focus, ideas } = await setup({ "official.sheet": { values }, "official.plot": { points: [{ id: "x", when: "A secret." }] } });
  const { guide } = await turn("I look", "A door.");
  assert.match(guide, /Health.*\[passage\]\n\[player\] I look\n\n\[narrator\] A door\.$/s);
  assert.doesNotMatch(guide, /Trust|secret/);
  const option = (text: string) => ({ label: text, call: "main@1/respond", input: { text } });
  assert.deepEqual(await ideas(), [{ type: "choices", options: ["I run", "I hide", "3 coins for you!"].map(option) }]);
  await turn("I open it", "A wolf!", { name: "combat@1/start", input: { enemy: "Wolf", hp: 8, attack: 3 } });
  assert.match(JSON.stringify(await focus()), /combat@1\/attack/);
  assert.deepEqual(await ideas(), []);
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

test("switching off facts withdraws them once, and undo restores what the narrator knew", async () => {
  const { game, turn } = await setup({ "official.items": { start: [{ name: "Coin" }] } });
  const before = opening(game);
  assert.match(before, /Dice: when/);
  assert.ok((await game.call("kernel@1/change", { off: ["official.checks", "official.items"] })).ok);
  const { narrator } = await turn("I climb", "You climb.");
  assert.match(narrator, /\[facts\]\nNo longer true: [^\n]*carries: Coin[^\n]*Dice: when[^\n]*\.\.\.[^\n]*$/);
  assert.doesNotMatch(narrator, /Never mention dice/);
  assert.equal((await turn("I climb higher", "You climb.")).narrator, "[player] I climb higher");
  for (let i = 0; i < 3; i++) assert.ok((await game.call("kernel@1/undo", null)).ok);
  assert.equal(opening(game), before);
  assert.ok(game.plugins().find(({ id }) => id === "official.checks")?.on);
  assert.equal((await turn("I climb again", "You reach.")).narrator, "[player] I climb again");
});

test("a narrator that starts late hears facts already told elsewhere", async () => {
  const early = definePlugin({ id: "test.early", uses: { kernel, facts: every(facts) } }).provide(main, {
    async takeOver(_, ctx) {
      for (const keeper of ctx.use.facts) await keeper.tell({ before: "", news: "[player] I see Ann." });
      return null;
    },
    respond: (_, ctx) => ctx.use.kernel.handoff({ to: "official.narrator", data: { reason: "start" } }),
  });
  const app = createKernel({ plugins: [storageSqlite(":memory:"), modelDemo(), early, ...gamePlugins], texts: officialTexts });
  const game = await app.create({
    id: "late",
    main: "test.early",
    plugins: ["test.early", "official.narrator", "official.sheet", "official.plot", "official.items", "official.lore", "official.checks"],
    settings: {
      "official.sheet": { values },
      "official.plot": { points: [{ id: "early", if: { tide: ["low"] }, tell: "The bridge is open." }] },
      "official.items": { start: [{ name: "Coin" }] },
      "official.lore": { entries: [{ id: "ann", name: "Ann", text: "Secretly a spy." }] },
    },
  });
  await game.resume();
  assert.equal(opening(game), "[]");
  assert.ok((await game.call("main@1/respond", { text: "Go on" })).ok);
  assert.match(opening(game), /Health: 20\/20.*The bridge is open\..*carries: Coin.*Ann: Secretly a spy\..*Dice: when/);
});

test("a full notebook takes something new only in place of a note", async () => {
  const note = (text: string, id?: string): Call => ({ name: "journal@1/note", input: { text, ...(id && { id }) } });
  const { turn, panel } = await setup({}, undefined, undefined, (last) => [note("New", /(note-\w+): Note 3$/m.exec(last)![1]!)]);
  await turn("I read", "Much.", ...Array.from({ length: 12 }, (_, i) => note(`Note ${i}`)));
  assert.match((await turn("I read on", "More.", note("New"))).judge, /The notes are full/);
  const [{ text }] = (await panel()) as unknown as [{ text: string }];
  assert.equal(text.split("\n\n").length, 12);
  assert.match(text, /^New\n/);
  assert.doesNotMatch(text, /Note 3$/m);
});

test("notes are kept once and replaced or dropped by id", async () => {
  const { turn, panel } = await setup({});
  const note = { name: "journal@1/note", input: { text: "Ann lied." } };
  await turn("Why?", "She lies.", note);
  const { judge } = await turn("Why?", "She lies.", note);
  const id = /Already in the notes:\n- (note-\w+): Ann lied\./.exec(judge)![1]!;
  assert.deepEqual(await panel(), [{ type: "card", title: "Notes", text: "Ann lied.", rows: [] }]);
  const revise = (text: string | null) => ({ name: "journal@1/note", input: { id, text } });
  await turn("I ask her", "Ann corrects herself.", revise("Ann admitted it."));
  assert.deepEqual(await panel(), [{ type: "card", title: "Notes", text: "Ann admitted it.", rows: [] }]);
  const recalled = await turn("I leave", "Her lie no longer matters.", revise(null));
  assert.ok(recalled.judge.includes(`${id}: Ann admitted it.`));
  assert.deepEqual(await panel(), []);
  assert.doesNotMatch((await turn("I wait", "Nothing.")).judge, /note-|Ann (lied|admitted)/);
});

test("legacy 9-plugin saves keep working across notes, plugin disable, undo, restore, and continued play", async () => {
  const legacyIds = [
    "official.bookkeeper",
    "official.combat",
    "official.guide",
    "official.items",
    "official.journal",
    "official.lore",
    "official.narrator",
    "official.plot",
    "official.sheet",
  ];
  let nextToolCalls: Call[] = [];
  const scripted = definePlugin({ id: "test.legacy-model", scope: "host" }).provide(model, {
    async text({ purpose }) {
      if (purpose === "judge") return { model: "test", text: "none", toolCalls: nextToolCalls.splice(0), usage: { input: 0, cached: 0, output: 0 } };
      if (purpose === "suggest") return { model: "test", text: "1. Look around", toolCalls: [], usage: { input: 0, cached: 0, output: 0 } };
      return { model: "test", text: "Fog curls along the pier.", toolCalls: [], usage: { input: 0, cached: 0, output: 0 } };
    },
  });
  const makeApp = (exclude?: string) =>
    createKernel({
      plugins: [storageSqlite(":memory:"), scripted, ...gamePlugins.filter((p) => p.id !== exclude)],
      texts: officialTexts,
    });
  const app = makeApp();
  const game = await app.create({
    id: "legacy-9",
    main: "official.narrator",
    plugins: legacyIds,
    origin: { world: "mistport", extensions: [] },
    settings: {
      "official.narrator": { world: "Mistport dock." },
      "official.sheet": { values: [{ id: "hp", name: "HP", start: 10, min: 0, max: 10, health: true, rule: "Health." }] },
      "official.plot": { points: [{ id: "dock", when: "The ferry departs.", tell: "The ferry waits." }] },
      "official.items": { start: [{ name: "Coin", count: 2 }] },
      "official.lore": { entries: [{ id: "ge", name: "Old Ge", text: "Keeps the key." }] },
    },
  });
  await game.resume();
  nextToolCalls = [{ name: "journal@1/note", input: { text: "Old Ge hides the ferry key." } }];
  assert.ok((await game.call("main@1/respond", { text: "Ask Old Ge about the key." })).ok);
  assert.ok((await game.views()).map((v) => game.render(v)).some((b) => b.type === "card" && b.text?.includes("Old Ge hides the ferry key.")));

  // Turn off official.journal, then verify undo restores it and save/restore preserves full playability.
  assert.ok((await game.call("kernel@1/change", { off: ["official.journal"] })).ok);
  assert.equal((await game.views()).map((v) => game.render(v)).some((b) => b.type === "card" && b.text?.includes("Old Ge hides the ferry key.")), false);
  const exported = await save(app, game.id);

  // Removing official.journal from installed packs breaks restore (missing_pack) and breaks undo into the note step (not_found).
  const missingJournalApp = makeApp("official.journal");
  const packs = findPacks();
  const packsWithoutJournal = { ...packs, plugins: new Map([...packs.plugins].filter(([id]) => id !== "official.journal")) };
  await assert.rejects(restore(missingJournalApp, packsWithoutJournal, exported), { code: "missing_pack" });
  const dbSteps = await app.save(game.id);
  const sharedMem = storageSqlite(":memory:");
  // Open on a shared DB without official.journal: current disabled tip opens, but undo into the note step fails with not_found!
  const withAll = createKernel({ plugins: [sharedMem, scripted, ...gamePlugins], texts: officialTexts });
  await withAll.restore("legacy-open", dbSteps);
  const withoutJournal = createKernel({ plugins: [sharedMem, scripted, ...gamePlugins.filter((p) => p.id !== "official.journal")], texts: officialTexts });
  const openedDisabled = await withoutJournal.open("legacy-open");
  const undoRes = await openedDisabled.call("kernel@1/undo", null);
  assert.ok(!undoRes.ok && undoRes.error.code === "not_found");

  // Full kernel restores cleanly, can undo back to the journal note, and continues playing.
  const freshApp = makeApp();
  const restored = await restore(freshApp, packs, exported);
  assert.ok((await restored.call("kernel@1/undo", null)).ok);
  assert.ok((await restored.views()).map((v) => restored.render(v)).some((b) => b.type === "card" && b.text?.includes("Old Ge hides the ferry key.")));
  assert.ok((await restored.call("main@1/respond", { text: "Board the ferry." })).ok);
  assert.ok(restored.steps().length > exported.steps.length);
});
