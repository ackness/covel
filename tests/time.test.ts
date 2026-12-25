import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { z } from "zod";
import { createKernel, defineContract, definePlugin, every, type Json } from "#kernel";
import { after } from "#contracts/after";
import { changes } from "#contracts/changes";
import { model } from "#contracts/model";
import { readValues, values } from "#contracts/values";
import { findPacks } from "../cli/packs.ts";
import { loadPlugins } from "../cli/plugins.ts";
import { restore, save } from "../cli/program.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";

const { plugins: gamePlugins, texts: officialTexts } = await loadPlugins();

type Call = { name: string; input: Json };

const probe = defineContract("probe@1", {
  scope: "host",
  methods: {
    values: { input: z.null(), output: values.methods.values.output, effect: "read", callers: ["player"] },
  },
});

async function setup(
  settings: Record<string, Record<string, Json>> = {},
  {
    language = "en",
    plugins = ["official.narrator", "official.bookkeeper", "official.plot", "official.time"],
    games = ":memory:",
  }: { language?: string; plugins?: string[]; games?: string } = {},
) {
  const asked: { purpose: string; messages: { role: string; text: string }[]; tools: { name: string; description: string }[] }[] = [];
  const announced: { id: string; before: number | string; now: number | string }[] = [];
  let next: { story: string; calls: Call[] } = { story: "It begins.", calls: [] };
  const scripted = definePlugin({ id: "test.model", scope: "host" }).provide(model, {
    async text({ purpose, messages, tools }) {
      asked.push({ purpose, messages: structuredClone(messages), tools: structuredClone(tools) });
      const toolCalls = purpose === "judge" ? next.calls.splice(0) : [];
      return { model: "test", text: purpose === "judge" ? "none" : next.story, toolCalls, usage: { input: 0, cached: 0, output: 0 } };
    },
  });
  const spy = definePlugin({ id: "test.spy", scope: "host", uses: { providers: every(values) } })
    .provide(probe, { values: async (_, ctx) => Object.fromEntries(await readValues(ctx.use.providers)) })
    .provide(changes, {
      async changed(change) {
        announced.push(change);
        return null;
      },
    });
  const makeKernel = () => createKernel({ plugins: [storageSqlite(games), scripted, spy, ...gamePlugins], texts: officialTexts });
  const kernel = makeKernel();
  const game = await kernel.create({
    id: "g",
    main: "official.narrator",
    language,
    plugins,
    origin: { world: "mist-harbour", extensions: [] },
    settings: { ...(plugins.includes("official.plot") ? { "official.plot": { points: [] } } : {}), ...settings },
  });
  await game.resume();
  return {
    kernel,
    makeKernel,
    game,
    asked,
    announced,
    async read(target = game) {
      const res = await target.call("probe@1/values", null);
      assert.ok(res.ok, JSON.stringify(res));
      return res.value as Record<string, number | string>;
    },
    async turn(text: string, story = "Time moves on.", ...calls: Call[]) {
      next = { story, calls };
      asked.length = 0;
      announced.length = 0;
      const res = await game.call("main@1/respond", { text });
      assert.ok(res.ok, JSON.stringify(res));
      return {
        narrator: asked.find((r) => r.purpose === "narrate")?.messages ?? [],
        judge: asked.find((r) => r.purpose === "judge")?.messages ?? [],
        tools: asked.find((r) => r.purpose === "judge")?.tools ?? [],
        messages: game.steps().at(-1)!.shows.slice(1).map((s) => game.render(s, language)).map((b) => (b.type === "text" ? b.text : "")),
      };
    },
    panel: async (lang = language) =>
      (await game.views()).filter((v) => v.place === "panel").map((v) => game.render(v, lang)),
  };
}

test("after@1 runs sequentially after reviewers without conflicting with bookkeeper plot changes", async () => {
  const seen: string[] = [];
  const scripted = definePlugin({ id: "test.model", scope: "host" }).provide(model, {
    async text({ purpose }) {
      const toolCalls = purpose === "judge" ? [{ name: "plot@1/happened", input: { id: "spoken" } }] : [];
      return { model: "test", text: purpose === "judge" ? "none" : "You speak.", toolCalls, usage: { input: 0, cached: 0, output: 0 } };
    },
  });
  const counter = definePlugin({
    id: "test.counter",
    uses: { listeners: every(changes) },
    state: { turns: z.int().default(0) },
  })
    .provide(values, { values: async (_, ctx) => ({ turns: await ctx.state.get("turns") }) })
    .provide(after, {
      async after({ news, story }, ctx) {
        seen.push(`${news}|${story}`);
        if (!news.startsWith("[player]")) return null;
        const before = await ctx.state.get("turns");
        const now = before + 1;
        await ctx.state.set("turns", now);
        for (const listener of ctx.use.listeners) await listener.changed({ id: "turns", before, now });
        return null;
      },
    });
  const kernel = createKernel({ plugins: [storageSqlite(":memory:"), scripted, counter, ...gamePlugins], texts: officialTexts });
  const points: Json = [
    { id: "spoken", quest: "Talk", goal: "Speak once", when: "The player spoke." },
    { id: "passed", quest: "Wait", goal: "Let a turn pass", if: { turns: { min: 1 } } },
  ];
  const game = await kernel.create({
    id: "g",
    main: "official.narrator",
    plugins: ["official.narrator", "official.bookkeeper", "official.plot", "test.counter"],
    settings: { "official.plot": { points } },
  });
  await game.resume();
  assert.ok((await game.call("main@1/respond", { text: "Hello" })).ok);
  assert.deepEqual(seen, ['[event] {"reason":"start"}|You speak.', "[player] Hello|You speak."]);
  const panel = (await game.views()).map((view) => game.render(view));
  assert.deepEqual(panel, [
    { type: "card", title: "Talk (1/1)", rows: [{ name: "Speak once", value: "done" }] },
    { type: "card", title: "Wait (1/1)", rows: [{ name: "Let a turn pass", value: "done" }] },
  ]);
});

test("clock advances per player turn, wraps parts into days, and notifies plot through values@1 and changes@1", async () => {
  const points: Json = [
    { id: "dusk", quest: "Watch", goal: "Reach Dusk", if: { part: ["Dusk"] } },
    { id: "nextday", quest: "Watch", goal: "Survive until day 4", if: { day: { min: 4 } }, tell: "Dawn breaks on day four." },
  ];
  const { read, turn, announced, panel } = await setup({
    "official.time": { clock: { parts: ["Dawn", "Dusk", "Night"], start: 1, day: 3 } },
    "official.plot": { points },
  });
  // Opening is an [event], so the clock stays at the start; Dusk is due from the start.
  assert.deepEqual(await read(), { day: 3, part: "Dusk", days: 0, elapsed: 0 });
  await turn("I stand watch");
  assert.deepEqual(await read(), { day: 3, part: "Night", days: 0, elapsed: 1 });
  assert.deepEqual(announced, [
    { id: "part", before: "Dusk", now: "Night" },
    { id: "elapsed", before: 0, now: 1 },
  ]);
  await turn("I keep watch");
  assert.deepEqual(await read(), { day: 4, part: "Dawn", days: 1, elapsed: 2 });
  assert.deepEqual(announced, [
    { id: "day", before: 3, now: 4 },
    { id: "part", before: "Night", now: "Dawn" },
    { id: "days", before: 0, now: 1 },
    { id: "elapsed", before: 1, now: 2 },
  ]);
  assert.deepEqual(await panel(), [
    { type: "card", title: "Watch (2/2)", rows: [{ name: "Reach Dusk", value: "done" }, { name: "Survive until day 4", value: "done" }] },
    { type: "card", title: "Time", rows: [{ name: "Date", value: "Day 4" }, { name: "Time of day", value: "Dawn" }] },
  ]);
});

test("clock defaults cleanly without settings, ignores non-player events, and refuses invalid settings", async () => {
  const { read, turn } = await setup({}, { language: "zh-CN", plugins: ["official.narrator", "official.bookkeeper", "official.checks", "official.time"] });
  assert.deepEqual(await read(), { day: 1, part: "早晨", days: 0, elapsed: 0 });
  // Trigger a dice check handoff: player turn counts once, the follow-up [event] does not double-count.
  await turn("I climb", "You reach for the ledge.", { name: "check@1/attempt", input: { what: "climb", difficulty: "normal" } });
  assert.deepEqual(await read(), { day: 1, part: "午后", days: 0, elapsed: 1 });

  await assert.rejects(setup({ "official.time": { clock: { parts: ["A", "B"], start: 2 } } }), { code: "invalid_input" });
  await assert.rejects(setup({ "official.time": { clock: { parts: ["Day", "day"] } } }), { code: "invalid_input" });
  await assert.rejects(setup({ "official.time": { clock: { day: 0 } } }), { code: "invalid_input" });
});

test("narrator hears time in the newest message with stable prefix, and bookkeeper gets fixed rules separately", async () => {
  const { game, asked, turn } = await setup({
    "official.time": { clock: { parts: ["Morning", "Evening"], start: 0, day: 1 } },
  });
  const firstNarrate = asked.find((r) => r.purpose === "narrate")!.messages;
  assert.doesNotMatch(firstNarrate[0]!.text, /Current time/, "time never enters the system prompt");
  assert.match(firstNarrate.at(-1)!.text, /\[facts\]\nCurrent time: Day 1, Morning$/);

  const turn1 = await turn("I look around");
  // Prompt prefix must stay identical to the earlier request.
  assert.deepEqual(turn1.narrator.slice(0, firstNarrate.length), firstNarrate);
  assert.equal(turn1.narrator.at(-1)!.text, "[player] I look around", "unchanged time is not repeated");
  const judge1 = turn1.judge.at(-1)!.text;
  assert.match(judge1, /Morning > Evening[^]*Current time: Day 1, Morning/);

  const turn2 = await turn("I wait");
  assert.deepEqual(turn2.narrator.slice(0, turn1.narrator.length), turn1.narrator);
  assert.match(turn2.narrator.at(-1)!.text, /\[facts\]\nCurrent time: Day 1, Evening$/);
  assert.match(turn2.judge.at(-1)!.text, /Morning > Evening[^]*Current time: Day 1, Evening/);

  // Switching official.time off withdraws the fact cleanly and the story continues.
  assert.ok((await game.call("kernel@1/change", { off: ["official.time"] })).ok);
  const turn3 = await turn("I walk on");
  assert.match(turn3.narrator.at(-1)!.text, /No longer true:.*Current time: Day 1, Evening/);
  assert.equal((await turn("Still walking")).narrator.at(-1)!.text, "[player] Still walking");
});

test("time panel renders localized date and time of day for every reader language", async () => {
  const { turn, panel } = await setup({}, { plugins: ["official.narrator", "official.time"] });
  assert.deepEqual(await panel("en"), [
    { type: "card", title: "Time", rows: [{ name: "Date", value: "Day 1" }, { name: "Time of day", value: "Morning" }] },
  ]);
  assert.deepEqual(await panel("zh-CN"), [
    { type: "card", title: "时间", rows: [{ name: "日期", value: "第 1 天" }, { name: "时段", value: "早晨" }] },
  ]);
  assert.deepEqual(await panel("ja"), [
    { type: "card", title: "時間", rows: [{ name: "日付", value: "1日目" }, { name: "時間帯", value: "朝" }] },
  ]);
  await turn("I walk");
  assert.deepEqual(await panel("zh-CN"), [
    { type: "card", title: "时间", rows: [{ name: "日期", value: "第 1 天" }, { name: "时段", value: "午后" }] },
  ]);
});

test("bookkeeper skips time cleanly without double-counting and reacts with plot in the same turn", async () => {
  const parts = ["Morning", "Afternoon", "Evening", "Night"];
  // From every part of Day 1, sleeping until morning lands on Day 2 Morning with zero off-by-one.
  for (const start of [0, 1, 2, 3]) {
    for (const input of [{ to: "morning" }, { days: 1, to: "Morning" }] as Json[]) {
      const { read, turn } = await setup({ "official.time": { clock: { parts, start, day: 1 } } });
      const res = await turn("We sleep until morning", "You sleep until dawn.", { name: "time@1/skip", input });
      assert.deepEqual(await read(), { day: 2, part: "Morning", days: 1, elapsed: 4 - start });
      assert.deepEqual(res.messages, ["Time passed: Day 2, Morning"]);
    }
  }

  // Whole days, world rule, same-turn plot@1/happened + time@1/skip, and refused invalid skip.
  const points: Json = [
    { id: "camp", quest: "Road", goal: "Make camp", when: "Camp was made." },
    { id: "arrive", quest: "Road", goal: "Reach the pass on day 4", if: { day: { min: 4 } } },
  ];
  const { read, turn, panel } = await setup({
    "official.time": { clock: { parts, start: 0, day: 1, rule: "Crossing the ridge takes three days." } },
    "official.plot": { points },
  });
  const first = await turn(
    "We make camp and travel for three days",
    "You pitch camp, then march for three days.",
    { name: "plot@1/happened", input: { id: "camp" } },
    { name: "time@1/skip", input: { days: 3 } },
  );
  assert.match(first.judge.at(-1)!.text, /Crossing the ridge takes three days\./);
  assert.deepEqual(await read(), { day: 4, part: "Morning", days: 3, elapsed: 12 });
  assert.deepEqual(first.messages, ["Goal reached: Make camp", "Time passed: Day 4, Morning", "Goal reached: Reach the pass on day 4"]);
  assert.deepEqual((await panel())[0], {
    type: "card",
    title: "Road (2/2)",
    rows: [{ name: "Make camp", value: "done" }, { name: "Reach the pass on day 4", value: "done" }],
  });

  // Invalid skips are refused without breaking the turn's normal +1 advance.
  await turn("I wait", "Nothing much.", { name: "time@1/skip", input: {} }, { name: "time@1/skip", input: { to: "Midnight" } });
  assert.deepEqual(await read(), { day: 4, part: "Afternoon", days: 3, elapsed: 13 });

  // Localized tool descriptions are sent to the bookkeeper in zh-CN.
  const zh = await setup({}, { language: "zh-CN" });
  const zhTurn = await zh.turn("我环顾四周", "安静。");
  assert.match(JSON.stringify(zhTurn.tools.find((t) => t.name === "time@1/skip")), /睡到次日早晨/);
});

test("clock survives undo, second routes, restart, and download/restore", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "covel-time-"));
  t.after(() => rm(dir, { recursive: true }));
  const games = join(dir, "games.db");
  const points: Json = [{ id: "dawn", quest: "Night", goal: "Reach Day 2", if: { day: { min: 2 } } }];
  const { kernel, makeKernel, game, read, turn, panel } = await setup(
    { "official.time": { clock: { parts: ["Morning", "Evening"], start: 0, day: 1 } }, "official.plot": { points } },
    { games },
  );

  await turn("I walk");
  const afterStep1 = game.steps().at(-1)!.seq;
  assert.deepEqual(await read(), { day: 1, part: "Evening", days: 0, elapsed: 1 });

  await turn("We sleep until morning", "You sleep.", { name: "time@1/skip", input: { to: "Morning" } });
  assert.deepEqual(await read(), { day: 2, part: "Morning", days: 1, elapsed: 2 });

  // Restart: reopen from SQLite and verify state matches.
  const reopened = await makeKernel().open("g");
  assert.deepEqual(await read(reopened), { day: 2, part: "Morning", days: 1, elapsed: 2 });

  // Download and restore into a fresh game.
  const exported = await save(kernel, "g");
  const restored = await restore(makeKernel(), findPacks(), exported);
  assert.deepEqual(await read(restored), { day: 2, part: "Morning", days: 1, elapsed: 2 });

  // Undo across the skip restores Day 1 Evening and un-completes Day 2 plot point.
  assert.ok((await game.call("kernel@1/undo", null)).ok);
  assert.deepEqual(await read(), { day: 1, part: "Evening", days: 0, elapsed: 1 });
  assert.deepEqual((await panel())[0], { type: "card", title: "Night (0/1)", rows: [{ name: "Reach Day 2", value: "open" }] });

  // Undo across the normal advance restores Day 1 Morning.
  assert.ok((await game.call("kernel@1/undo", null)).ok);
  assert.deepEqual(await read(), { day: 1, part: "Morning", days: 0, elapsed: 0 });

  // Second route via goto branches cleanly from step 1 with a different skip.
  assert.ok((await game.call("kernel@1/goto", { step: afterStep1 })).ok);
  assert.deepEqual(await read(), { day: 1, part: "Evening", days: 0, elapsed: 1 });
  await turn("We sail for two days", "Two days pass.", { name: "time@1/skip", input: { days: 2 } });
  assert.deepEqual(await read(), { day: 3, part: "Evening", days: 2, elapsed: 5 });
});
