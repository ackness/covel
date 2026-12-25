import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createKernel, definePlugin, type Json } from "#kernel";
import { model, type Message } from "#contracts/model";
import { loadPlugins } from "../cli/plugins.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";

const { plugins: gamePlugins, texts: officialTexts } = await loadPlugins();

type Call = { name: string; input: Json };

async function setup(
  t: TestContext,
  settings: Record<string, Record<string, Json>>,
  options: { plugins?: string[]; language?: string } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), "covel-b7-"));
  t.after(() => rm(dir, { recursive: true }));
  const db = join(dir, "games.db");
  const asked: { purpose: string; last: string; messages: Message[] }[] = [];
  let next: { story: string; calls: Call[] } = { story: "It begins.", calls: [] };
  const makeModel = () =>
    definePlugin({ id: "test.model", scope: "host" }).provide(model, {
      async text({ purpose, messages }) {
        asked.push({ purpose, last: messages.at(-1)!.text, messages: structuredClone(messages) });
        const judge = purpose === "judge";
        return {
          model: "test",
          text: judge ? "none" : next.story,
          toolCalls: judge ? next.calls.splice(0) : [],
          usage: { input: 0, cached: 0, output: 0 },
        };
      },
    });
  const makeKernel = () => createKernel({ plugins: [storageSqlite(db), makeModel(), ...gamePlugins], texts: officialTexts, random: () => 0.5 });
  const kernel = makeKernel();
  const plugins = options.plugins ?? ["official.narrator", "official.bookkeeper", "official.time", "official.sheet", "official.items", "official.plot"];
  const game = await kernel.create({ id: "g", plugins, main: "official.narrator", language: options.language ?? "en", settings });
  await game.resume();
  const viewsOf = async (target = game, language?: string, ...places: string[]) =>
    (await target.views())
      .filter((view) => places.length === 0 || places.includes(view.place))
      .map((view) => ({ plugin: view.plugin, place: view.place, block: target.render(view, language) }));
  return {
    kernel,
    makeKernel,
    game,
    viewsOf,
    async turn(text: string, story: string, ...calls: Call[]) {
      next = { story, calls };
      asked.length = 0;
      const result = await game.call("main@1/respond", { text });
      assert.ok(result.ok, JSON.stringify(result));
      const of = (purpose: string) => asked.find((request) => request.purpose === purpose);
      return { narrator: of("narrate")?.last ?? "", messages: of("narrate")?.messages ?? [] };
    },
  };
}

test("quests show giver, reward and deadline, pay rewards on completion, and auto-expire via official.time values@1", async (t) => {
  const values: Json = [{ id: "rep", name: "Reputation", start: 0, min: 0, max: 10, rule: "Rises on commissions." }];
  const points: Json = [
    {
      id: "deliver-lamp",
      quest: "Lantern Run",
      about: "Carry a cold-light lamp to the tower.",
      giver: "Su Yao",
      reward: "Signal Whistle and +2 Reputation",
      goal: "Deliver the lamp before Day 2",
      when: "The player hands the lamp to the keeper.",
      deadline: { if: { day: { min: 2 } }, label: "Before Day 2", missed: "The fog closed in and the tower went dark." },
      rewards: [{ item: "Signal Whistle", about: "Calls the ferry." }, { value: "rep", by: 2 }],
    },
    {
      id: "repair-bell",
      quest: "Clocktower Watch",
      giver: "Old Ge",
      reward: "Harbor Pass",
      goal: "Oil the bell chain",
      when: "The player oils the chain.",
      rewards: [{ item: "Harbor Pass" }],
    },
  ];
  const { game, turn, viewsOf, kernel, makeKernel } = await setup(t, {
    "official.time": { clock: { parts: ["Morning", "Evening"], start: 0, day: 1 } },
    "official.sheet": { values },
    "official.plot": { points },
  });

  // Initial card shows giver, reward, and open deadline label in en/zh-CN/ja.
  const plotCards = (await viewsOf(game, "en", "panel")).filter((v) => v.plugin === "official.plot");
  assert.deepEqual(plotCards[0], {
    plugin: "official.plot",
    place: "panel",
    block: {
      type: "card",
      title: "Lantern Run (0/1)",
      text: "Carry a cold-light lamp to the tower.",
      rows: [
        { name: "Giver", value: "Su Yao" },
        { name: "Reward", value: "Signal Whistle and +2 Reputation" },
        { name: "Deliver the lamp before Day 2", value: "open (Before Day 2)" },
      ],
    },
  });
  const zhCard = (await viewsOf(game, "zh-CN", "panel")).find((v) => v.plugin === "official.plot")!.block;
  assert.equal(zhCard.type, "card");
  assert.deepEqual(zhCard.rows.map((r) => r.name), ["\u59d4\u6258\u4eba", "\u62a5\u916c", "Deliver the lamp before Day 2"]);
  const jaCard = (await viewsOf(game, "ja", "panel")).find((v) => v.plugin === "official.plot")!.block;
  assert.equal(jaCard.type, "card");
  assert.deepEqual(jaCard.rows.map((r) => r.name), ["\u4f9d\u983c\u4eba", "\u5831\u916c", "Deliver the lamp before Day 2"]);

  // Completing repair-bell pays out its structured item reward; bookkeeper plot@1/begin accepts giver + reward too.
  const t1 = await turn(
    "I oil the chain and accept Meg's errand",
    "Old Ge hands you a pass. Iron Meg asks you to check the vault for 3 silver.",
    { name: "plot@1/happened", input: { id: "repair-bell" } },
    { name: "plot@1/begin", input: { quest: "Salt Vault", about: "Check the lock.", giver: "Iron Meg", reward: "3 silver", goals: ["Inspect lock"] } },
  );
  // After 1 player turn: clock moved Morning -> Evening (Day 1), so Lantern Run is still open.
  assert.match(JSON.stringify(await viewsOf(game, "en", "panel")), /Harbor Pass/);
  assert.match(JSON.stringify(await viewsOf(game, "en", "panel")), /Iron Meg.*3 silver/);
  assert.match(JSON.stringify(await viewsOf(game, "en", "panel")), /open \(Before Day 2\)/);

  // Turn 2: clock advances Evening -> Day 2 Morning -> changes@1 auto-expires Lantern Run!
  const beforeExpireSeq = game.steps().at(-1)!.seq;
  const t2 = await turn("I wander the docks", "Dawn breaks over the pier.");
  assert.deepEqual(t2.messages.slice(0, t1.messages.length), t1.messages, "narrator prompt prefix stays cache-safe");
  const notices = game.steps().at(-1)!.shows.map((s) => game.render(s, "en"));
  assert.ok(notices.some((b) => b.type === "text" && b.text === "Deadline passed (Before Day 2): Deliver the lamp before Day 2"));
  assert.match(JSON.stringify(await viewsOf(game, "en", "panel")), /"Deliver the lamp before Day 2","value":"missed"/);

  // Next turn receives the deadline.missed narrative cue via facts@1/tell (and cannot be completed after expiring).
  const t3 = await turn("I look at the tower", "No light shines.", { name: "plot@1/happened", input: { id: "deliver-lamp" } });
  assert.match(t3.narrator, /The fog closed in and the tower went dark\./);
  assert.doesNotMatch(JSON.stringify((await viewsOf(game, "en", "panel")).filter((v) => v.plugin === "official.items")), /Signal Whistle/);

  // Restart + download/restore preserve missed deadline; second route from before Day 2 lets player finish in time and collect rewards!
  const reopened = await makeKernel().open("g");
  assert.match(JSON.stringify(await viewsOf(reopened, "en", "panel")), /"Deliver the lamp before Day 2","value":"missed"/);
  const saved = await kernel.save("g");
  const restored = await kernel.restore("g-copy", saved);
  assert.match(JSON.stringify(await viewsOf(restored, "en", "panel")), /"Deliver the lamp before Day 2","value":"missed"/);

  assert.ok((await game.call("kernel@1/goto", { step: beforeExpireSeq })).ok);
  await turn("I sprint to the tower", "You hand over the lamp just before dawn.", { name: "plot@1/happened", input: { id: "deliver-lamp" } });
  assert.match(JSON.stringify(await viewsOf(game, "en", "panel")), /Signal Whistle/);
  assert.match(JSON.stringify(await viewsOf(game, "en", "status")), /"2\/10"/);
});

test("quest deadlines degrade cleanly when official.time is off or absent, and disabling official.plot keeps game playable", async (t) => {
  const points: Json = [
    {
      id: "timed",
      quest: "Tide Delivery",
      giver: "Su Yao",
      goal: "Reach the dock",
      when: "You reach the dock.",
      deadline: { if: { day: { min: 2 } }, label: "Before Day 2" },
    },
  ];
  const { game, turn, viewsOf } = await setup(
    t,
    { "official.plot": { points } },
    { plugins: ["official.narrator", "official.bookkeeper", "official.plot"] },
  );
  await turn("I walk slowly", "Mist curls.");
  await turn("I wait longer", "Still mist.");
  assert.match(JSON.stringify(await viewsOf(game, "en", "panel")), /open \(Before Day 2\)/);

  assert.ok((await game.call("kernel@1/change", { off: ["official.plot"] })).ok);
  assert.deepEqual(await viewsOf(game, "en", "panel"), []);
  await turn("I keep walking", "Lamps glow.");
});
