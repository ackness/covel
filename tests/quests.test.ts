import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createKernel, definePlugin, type Json } from "#kernel";
import { model, type Message } from "#contracts/model";
import { checkPack } from "../cli/check.ts";
import { findPacks, worldsFolder } from "../cli/packs.ts";
import { loadPlugins } from "../cli/plugins.ts";
import { loadWorld } from "../cli/program.ts";
import { modelDemo } from "../plugins/model-demo/index.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";
import { createWeb } from "../web/server.ts";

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
  const plotCards = (await viewsOf(game, "en", "panel")).filter((v) => v.plugin === "official.plot" && v.block.type === "card");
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
  const zhCard = (await viewsOf(game, "zh-CN", "panel")).find((v) => v.plugin === "official.plot" && v.block.type === "card")!.block;
  assert.equal(zhCard.type, "card");
  assert.deepEqual(zhCard.rows.map((r) => r.name), ["\u59d4\u6258\u4eba", "\u62a5\u916c", "Deliver the lamp before Day 2"]);
  const jaCard = (await viewsOf(game, "ja", "panel")).find((v) => v.plugin === "official.plot" && v.block.type === "card")!.block;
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

test("plot@1/search and plot@1/filter query visible quests, hide secrets, and survive undo/restart/restore/branches", async (t) => {
  const points: Json = [
    {
      id: "lamp",
      quest: "Lantern Run",
      about: "Bring a cold-light lamp before dawn.",
      giver: "Su Yao",
      reward: "Signal Whistle",
      goal: "Carry lamp to tower",
      when: "Player delivers lamp.",
      deadline: { if: { day: { min: 2 } }, label: "Before Day 2" },
    },
    {
      id: "bell",
      quest: "Clocktower Watch",
      about: "Keep the fog bell turning.",
      giver: "Old Ge",
      reward: "Harbor Pass",
      goal: "Oil the bell chain",
      when: "Player oils the chain.",
    },
    {
      id: "salt",
      quest: "Salt Ledger",
      giver: "Su Yao",
      reward: "3 silver",
      goal: "Count the casks",
      when: "Player counts the casks.",
    },
    {
      id: "hidden-goal",
      quest: "Secret Vault",
      giver: "Iron Meg",
      goal: "Open the drowned hatch",
      hidden: true,
      when: "Player opens the hatch.",
    },
    {
      id: "locked-followup",
      quest: "Aftermath",
      giver: "Su Yao",
      goal: "Report to the council",
      after: ["bell"],
      when: "Player reports to the council.",
    },
    {
      id: "secret-event",
      when: "Someone drops a cipher.",
      tell: "A cipher slips under the door.",
    },
  ];
  const { game, turn, viewsOf, kernel, makeKernel } = await setup(t, {
    "official.time": { clock: { parts: ["Morning", "Evening"], start: 0, day: 1 } },
    "official.plot": { points },
  });

  // Read-only search commits zero steps and never exposes hidden or prerequisite-locked quests.
  const stepsBefore = game.steps().length;
  const allRes = await game.call("plot@1/search", {});
  assert.ok(allRes.ok);
  assert.equal(game.steps().length, stepsBefore);
  const allNames = (allRes.value as { quest: string }[]).map((q) => q.quest);
  assert.deepEqual(allNames, ["Lantern Run", "Clocktower Watch", "Salt Ledger"]);

  // Search by giver (case-insensitive) and keyword query across title/about/reward/deadline/goal.
  const byGiver = await game.call("plot@1/search", { giver: "su yao" });
  assert.ok(byGiver.ok);
  assert.deepEqual((byGiver.value as { quest: string }[]).map((q) => q.quest), ["Lantern Run", "Salt Ledger"]);

  const byReward = await game.call("plot@1/search", { query: "whistle" });
  assert.ok(byReward.ok);
  assert.deepEqual((byReward.value as { quest: string }[]).map((q) => q.quest), ["Lantern Run"]);

  const byDeadline = await game.call("plot@1/search", { query: "day 2" });
  assert.ok(byDeadline.ok);
  assert.deepEqual((byDeadline.value as { quest: string }[]).map((q) => q.quest), ["Lantern Run"]);

  const secretProbe = await game.call("plot@1/search", { query: "drowned" });
  assert.ok(secretProbe.ok);
  assert.deepEqual(secretProbe.value, []);

  // Turn 1: complete bell (unlocks Aftermath) -> Morning -> Evening; Turn 2: Day 2 expires Lantern Run.
  await turn("I oil the chain", "The bell turns.", { name: "plot@1/happened", input: { id: "bell" } });
  await turn("I wait till dawn", "Day 2 breaks.");

  const byStatus = async (status: "open" | "done" | "missed") => {
    const res = await game.call("plot@1/search", { status });
    assert.ok(res.ok);
    return (res.value as { quest: string }[]).map((q) => q.quest);
  };
  assert.deepEqual(await byStatus("open"), ["Salt Ledger", "Aftermath"]);
  assert.deepEqual(await byStatus("done"), ["Clocktower Watch"]);
  assert.deepEqual(await byStatus("missed"), ["Lantern Run"]);

  // Panel filter bar shows status + giver buttons in en/zh-CN/ja.
  const plotViews = async (target = game, lang = "en") =>
    (await viewsOf(target, lang, "panel")).filter((v) => v.plugin === "official.plot").map((v) => v.block);
  const initialChoices = (await plotViews())[0]!;
  assert.equal(initialChoices.type, "choices");
  assert.deepEqual(
    initialChoices.options.map((o) => o.label),
    ["Open (2)", "Done (1)", "Missed (1)", "Giver: Su Yao", "Giver: Old Ge"],
  );
  const zhChoices = (await plotViews(game, "zh-CN"))[0]!;
  assert.equal(zhChoices.type, "choices");
  assert.deepEqual(zhChoices.options.slice(0, 4).map((o) => o.label), [
    "\u8fdb\u884c\u4e2d\uff082\uff09",
    "\u5df2\u5b8c\u6210\uff081\uff09",
    "\u5df2\u843d\u7a7a\uff081\uff09",
    "\u59d4\u6258\u4eba\uff1aSu Yao",
  ]);
  const jaChoices = (await plotViews(game, "ja"))[0]!;
  assert.equal(jaChoices.type, "choices");
  assert.equal(jaChoices.options[0]!.label, "\u9032\u884c\u4e2d\uff082\uff09");

  // Filtering updates panel cards; repeating the exact same filter commits NO extra step.
  const beforeFilterSeq = game.steps().at(-1)!.seq;
  assert.ok((await game.call("plot@1/filter", { status: "missed" })).ok);
  const afterFilterSteps = game.steps().length;
  assert.ok((await game.call("plot@1/filter", { status: "missed" })).ok);
  assert.equal(game.steps().length, afterFilterSteps, "no-op filter stores no step");

  const missedBlocks = await plotViews();
  assert.equal(missedBlocks[0]!.type, "choices");
  assert.equal(missedBlocks[0]!.options[0]!.label, "All (4)");
  const missedTitles = missedBlocks.filter((b) => b.type === "card").map((b) => b.title);
  assert.deepEqual(missedTitles, ["Lantern Run (0/1)"]);

  // Unmatched query filter displays an empty-state card + reset button.
  assert.ok((await game.call("plot@1/filter", { query: "nonexistent" })).ok);
  const emptyBlocks = await plotViews();
  assert.equal(emptyBlocks[1]!.type, "card");
  assert.equal(emptyBlocks[1]!.title, "No matching quests");

  // Restart and save/restore preserve the active filter; undo reverts back to missed filter; goto branches cleanly.
  const reopened = await makeKernel().open("g");
  assert.deepEqual((await plotViews(reopened)).filter((b) => b.type === "card").map((b) => b.title), ["No matching quests"]);
  const restored = await kernel.restore("g-copy", await kernel.save("g"));
  assert.deepEqual((await plotViews(restored)).filter((b) => b.type === "card").map((b) => b.title), ["No matching quests"]);

  assert.ok((await reopened.call("kernel@1/undo", null)).ok);
  assert.deepEqual((await plotViews(reopened)).filter((b) => b.type === "card").map((b) => b.title), ["Lantern Run (0/1)"]);

  assert.ok((await reopened.call("kernel@1/goto", { step: beforeFilterSeq })).ok);
  assert.ok((await reopened.call("plot@1/filter", { giver: "Old Ge" })).ok);
  assert.deepEqual((await plotViews(reopened)).filter((b) => b.type === "card").map((b) => b.title), ["Clocktower Watch (1/1)"]);
});

test("quest pack passes checkPack, works in CLI and Web HTTP, and leaves mist-harbour unchanged", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "covel-b7-pack-"));
  t.after(() => rm(dir, { recursive: true }));
  const packsDir = join(dir, "packs");
  const worldDir = join(packsDir, "questport");
  const gamesDb = join(dir, "games.db");
  await mkdir(worldDir, { recursive: true });
  await writeFile(
    join(worldDir, "world.json"),
    JSON.stringify({
      title: { en: "Questport", zh: "\u59d4\u6258\u6e2f" },
      summary: { en: "Timed harbor errands.", zh: "\u9650\u65f6\u6e2f\u53e3\u59d4\u6258\u3002" },
      main: "official.narrator",
      plugins: ["official.narrator", "official.time", "official.plot"],
      settings: {
        "official.narrator": { world: { file: { en: "world.en.md", zh: "world.zh.md" } } },
        "official.time": { clock: { parts: ["Morning", "Evening"], start: 0, day: 1 } },
        "official.plot": { points: { file: { en: "plot.en.json", zh: "plot.zh.json" } } },
      },
    }),
  );
  await writeFile(join(worldDir, "world.en.md"), "A foggy quay.");
  await writeFile(join(worldDir, "world.zh.md"), "\u4e00\u5ea7\u96fe\u7801\u5934\u3002");
  await writeFile(
    join(worldDir, "plot.en.json"),
    JSON.stringify([
      {
        id: "lamp",
        quest: "Lantern Run",
        giver: "Su Yao",
        reward: "Signal Whistle",
        goal: "Carry lamp to tower",
        when: "Deliver lamp.",
        deadline: { if: { day: { min: 2 } }, label: "Before Day 2" },
      },
      {
        id: "bell",
        quest: "Clocktower Watch",
        giver: "Old Ge",
        reward: "Harbor Pass",
        goal: "Oil the chain",
        when: "Oil chain.",
      },
    ]),
  );
  await writeFile(
    join(worldDir, "plot.zh.json"),
    JSON.stringify([
      {
        id: "lamp",
        quest: "\u9001\u706f",
        giver: "\u82cf\u7a88",
        reward: "\u4fe1\u53f7\u54e8",
        goal: "\u628a\u706f\u9001\u5230\u706f\u5854",
        when: "\u628a\u706f\u4ea4\u7ed9\u5b88\u5854\u4eba\u3002",
        deadline: { if: { day: { min: 2 } }, label: "\u7b2c2\u5929\u524d" },
      },
      {
        id: "bell",
        quest: "\u949f\u5854\u503c\u5b88",
        giver: "\u8001\u845b",
        reward: "\u6e2f\u53e3\u901a\u884c\u8bc1",
        goal: "\u7ed9\u949f\u94fe\u4e0a\u6cb9",
        when: "\u7ed9\u949f\u94fe\u4e0a\u6cb9\u3002",
      },
    ]),
  );

  const packs = findPacks({ packs: packsDir });
  const checked = await checkPack(packs, worldDir, gamesDb);
  assert.deepEqual(checked.problems, []);
  assert.equal(checked.games.length, 2);

  // CLI: pick option 1 (Giver: Su Yao), then play 2 turns so Day 2 expires Lantern Run, then undo.
  const cli = spawnSync(
    process.execPath,
    ["cli/play.ts", "--demo", "--new", "--world", "questport", "--packs", packsDir, "--games", gamesDb, "--language", "en"],
    { input: "1\nLook around\nWait till dawn\n/undo\n/quit\n", encoding: "utf8" },
  );
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /1\. Giver: Su Yao/);
  assert.match(cli.stdout, /1\. All \(2\)/);
  assert.match(cli.stdout, /Deadline passed \(Before Day 2\): Carry lamp to tower/);

  // Web HTTP: POST /games/:id/call supports read-only plot@1/search and write plot@1/filter.
  const { plugins, texts } = await loadPlugins(packs);
  const kernel = createKernel({ plugins: [storageSqlite(":memory:"), modelDemo(), ...plugins], texts, random: () => 0.5 });
  const server = createWeb({ kernel, hasModel: false, packs }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  const post = async (path: string, body: Json) =>
    (await (await fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json()) as any;
  const { id } = await post("/games", { world: "questport", language: "zh-CN" });
  const searchRes = await post(`/games/${id}/call`, { name: "plot@1/search", input: { giver: "\u82cf\u7a88" }, request: "b7-s1" });
  assert.equal(searchRes.ok, true);
  assert.deepEqual(searchRes.value.map((q: { quest: string }) => q.quest), ["\u9001\u706f"]);
  const filterRes = await post(`/games/${id}/call`, { name: "plot@1/filter", input: { giver: "\u8001\u845b" }, request: "b7-f1" });
  assert.equal(filterRes.ok, true);
  const webGame = await kernel.open(id);
  const webCards = (await webGame.views()).filter((v) => v.plugin === "official.plot" && v.block.type === "card");
  assert.equal(webCards.length, 1);

  // Simple bundled world mist-harbour has no filter choices on its single plain quest.
  const harbour = await loadWorld(join(worldsFolder, "mist-harbour"), "en");
  const simple = await kernel.create({ id: "harbour", ...harbour.start, first: undefined });
  await simple.resume();
  assert.equal((await simple.views()).some((v) => v.plugin === "official.plot" && v.block.type === "choices"), false);
});
