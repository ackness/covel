import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { z } from "zod";
import { createKernel, defineContract, definePlugin, every, type Json } from "#kernel";
import { after } from "#contracts/after";
import { changes } from "#contracts/changes";
import { model } from "#contracts/model";
import { readValues, values } from "#contracts/values";
import { checkPack } from "../cli/check.ts";
import { findPacks } from "../cli/packs.ts";
import { mistHarbourFolder } from "./fixtures.ts";
import { loadPlugins } from "../cli/plugins.ts";
import { loadWorld, restore, save } from "../cli/program.ts";
import { modelDemo } from "../plugins/model-demo/index.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";
import { cleanup } from "./cleanup.ts";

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
    onStore,
  }: { language?: string; plugins?: string[]; games?: string; onStore?: (close: () => Promise<void>) => void } = {},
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
  const makeKernel = () => {
    const store = storageSqlite(games);
    onStore?.(() => store.close());
    return createKernel({ plugins: [store, scripted, spy, ...gamePlugins], texts: officialTexts });
  };
  const kernel = makeKernel();
  const game = await kernel.create({
    id: "g",
    main: "official.narrator",
    language,
    plugins,
    origin: { world: "mistport", extensions: [] },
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
  assert.deepEqual(panel.filter((b) => b.type === "card"), [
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
  assert.deepEqual(await read(), { day: 1, part: "\u65e9\u6668", days: 0, elapsed: 0 });
  // Trigger a dice check handoff: player turn counts once, the follow-up [event] does not double-count.
  await turn("I climb", "You reach for the ledge.", { name: "check@1/attempt", input: { what: "climb", difficulty: "normal" } });
  assert.deepEqual(await read(), { day: 1, part: "\u5348\u540e", days: 0, elapsed: 1 });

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
    { type: "card", title: "\u65f6\u95f4", rows: [{ name: "\u65e5\u671f", value: "\u7b2c 1 \u5929" }, { name: "\u65f6\u6bb5", value: "\u65e9\u6668" }] },
  ]);
  assert.deepEqual(await panel("ja"), [
    { type: "card", title: "\u6642\u9593", rows: [{ name: "\u65e5\u4ed8", value: "1\u65e5\u76ee" }, { name: "\u6642\u9593\u5e2f", value: "\u671d" }] },
  ]);
  await turn("I walk");
  assert.deepEqual(await panel("zh-CN"), [
    { type: "card", title: "\u65f6\u95f4", rows: [{ name: "\u65e5\u671f", value: "\u7b2c 1 \u5929" }, { name: "\u65f6\u6bb5", value: "\u5348\u540e" }] },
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
  const zhTurn = await zh.turn("Look around", "Quiet.");
  assert.match(JSON.stringify(zhTurn.tools.find((t) => t.name === "time@1/skip")), /\u7761\u5230\u6b21\u65e5\u65e9\u6668/);
});

test("clock survives undo, second routes, restart, and download/restore", async (t) => {
  const clean = cleanup(t);
  const dir = await mkdtemp(join(tmpdir(), "covel-time-"));
  clean.dir(dir);
  const games = join(dir, "games.db");
  const points: Json = [{ id: "dawn", quest: "Night", goal: "Reach Day 2", if: { day: { min: 2 } } }];
  const { kernel, makeKernel, game, read, turn, panel } = await setup(
    { "official.time": { clock: { parts: ["Morning", "Evening"], start: 0, day: 1 } }, "official.plot": { points } },
    { games, onStore: (c) => clean.add(c) },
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

test("calendar months, weekdays, era, and year rollover work and expose values to plot", async () => {
  const clock: Json = {
    era: "Campus year",
    year: 1,
    month: 2,
    day: 28,
    weekday: 5,
    start: 1,
    months: [
      { name: "Spring", days: 30 },
      { name: "Winter", days: 28 },
    ],
    weekdays: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"],
    parts: ["Morning", "Evening"],
  };
  const points: Json = [
    { id: "newyear", quest: "Year", goal: "Welcome Year 2", if: { year: { min: 2 }, month: ["Spring"], weekday: ["Sun"] } },
  ];
  const { read, turn, panel } = await setup({
    "official.time": { clock },
    "official.plot": { points },
  });
  assert.deepEqual(await read(), { day: 28, part: "Evening", days: 0, elapsed: 0, weekday: "Sat", month: "Winter", year: 1 });
  assert.deepEqual((await panel())[1], {
    type: "card",
    title: "Time",
    rows: [
      { name: "Date", value: "Campus year 1, Winter 28" },
      { name: "Weekday", value: "Sat" },
      { name: "Time of day", value: "Evening" },
    ],
  });

  // One player passage rolls over Winter 28 Evening -> Year 2, Spring 1 (Sun), Morning.
  const first = await turn("I stay up past midnight");
  assert.match(first.narrator.at(-1)!.text, /\[player\] I stay up past midnight/);
  assert.deepEqual(await read(), { day: 1, part: "Morning", days: 1, elapsed: 1, weekday: "Sun", month: "Spring", year: 2 });
  assert.deepEqual((await panel())[0], {
    type: "card",
    title: "Year (1/1)",
    rows: [{ name: "Welcome Year 2", value: "done" }],
  });

  // Next turn's narrator receives the new calendar date with era and weekday.
  const second = await turn("Happy new year", "Snow melts.", { name: "time@1/skip", input: { days: 30 } });
  assert.match(second.narrator.at(-1)!.text, /\[facts\]\nCurrent time: Campus year 2, Spring 1 \(Sun\), Morning(?:\n|$)/);
  assert.deepEqual(await read(), { day: 1, part: "Morning", days: 31, elapsed: 61, weekday: "Tue", month: "Winter", year: 2 });
  assert.deepEqual(second.messages, ["Time passed: Winter 1, Morning"]);

  // Invalid month/day/weekday settings are refused.
  await assert.rejects(setup({ "official.time": { clock: { months: [{ name: "Apr", days: 30 }], month: 2, day: 1 } } }), { code: "invalid_input" });
  await assert.rejects(setup({ "official.time": { clock: { months: [{ name: "Apr", days: 30 }], month: 1, day: 31 } } }), { code: "invalid_input" });
  await assert.rejects(setup({ "official.time": { clock: { weekdays: ["Mon", "Tue"], weekday: 2 } } }), { code: "invalid_input" });
});

test("multilingual calendar world passes checkPack in en and zh, and simple world stays untouched", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "covel-world-time-"));
  t.after(() => rm(root, { recursive: true }));
  const folder = join(root, "campus");
  await mkdir(folder);
  const enClock = {
    era: "Campus year",
    year: 1,
    month: 4,
    day: 8,
    weekday: 0,
    start: 0,
    months: [
      { name: "January", days: 31 }, { name: "February", days: 28 }, { name: "March", days: 31 }, { name: "April", days: 30 },
    ],
    weekdays: ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"],
    parts: ["Morning", "After school"],
    rule: "Club activities begin after school.",
  };
  const zhClock = {
    ...enClock,
    era: "\u5b66\u56ed\u5386",
    months: [
      { name: "1\u6708", days: 31 }, { name: "2\u6708", days: 28 }, { name: "3\u6708", days: 31 }, { name: "4\u6708", days: 30 },
    ],
    weekdays: ["\u5468\u4e00", "\u5468\u4e8c", "\u5468\u4e09", "\u5468\u56db", "\u5468\u4e94", "\u5468\u516d", "\u5468\u65e5"],
    parts: ["\u65e9\u6668", "\u653e\u5b66\u540e"],
    rule: "\u653e\u5b66\u540e\u5f00\u59cb\u793e\u56e2\u6d3b\u52a8\u3002",
  };
  await writeFile(join(folder, "time.en.json"), JSON.stringify(enClock));
  await writeFile(join(folder, "time.zh.json"), JSON.stringify(zhClock));
  await writeFile(join(folder, "plot.en.json"), JSON.stringify([
    { id: "club", quest: "Campus", goal: "Reach after school", if: { part: ["After school"], weekday: ["Monday"] } },
  ]));
  await writeFile(join(folder, "plot.zh.json"), JSON.stringify([
    { id: "club", quest: "\u6821\u56ed", goal: "\u7b49\u5230\u653e\u5b66\u540e", if: { part: ["\u653e\u5b66\u540e"], weekday: ["\u5468\u4e00"] } },
  ]));
  await writeFile(join(folder, "world.json"), JSON.stringify({
    title: { en: "Campus", zh: "\u6821\u56ed" },
    main: "official.narrator",
    plugins: ["official.narrator", "official.bookkeeper", "official.plot", "official.time"],
    settings: {
      "official.narrator": { world: "A campus story." },
      "official.time": { clock: { file: { en: "time.en.json", zh: "time.zh.json" } } },
      "official.plot": { points: { file: { en: "plot.en.json", zh: "plot.zh.json" } } },
    },
  }));

  const packs = findPacks({ packs: root });
  const { games, problems } = await checkPack(packs, folder);
  assert.deepEqual(problems, []);
  assert.deepEqual(games.map((g) => g.id), ["campus-en", "campus-zh"]);
  const enViews = (await games[0]!.views()).map((v) => games[0]!.render(v, "en"));
  const zhViews = (await games[1]!.views()).map((v) => games[1]!.render(v, "zh-CN"));
  assert.deepEqual(enViews[1], {
    type: "card",
    title: "Time",
    rows: [
      { name: "Date", value: "Campus year 1, April 8" },
      { name: "Weekday", value: "Monday" },
      { name: "Time of day", value: "After school" },
      { name: "Time rules", value: "Club activities begin after school." },
    ],
  });
  assert.deepEqual(zhViews[1], {
    type: "card",
    title: "\u65f6\u95f4",
    rows: [
      { name: "\u65e5\u671f", value: "\u5b66\u56ed\u5386 1 \u5e74 4\u6708 8 \u65e5" },
      { name: "\u661f\u671f", value: "\u5468\u4e00" },
      { name: "\u65f6\u6bb5", value: "\u653e\u5b66\u540e" },
      { name: "\u65f6\u95f4\u89c4\u5219", value: "\u653e\u5b66\u540e\u5f00\u59cb\u793e\u56e2\u6d3b\u52a8\u3002" },
    ],
  });
  // Plot point triggered on the first player turn in both languages.
  assert.deepEqual(enViews[0], { type: "card", title: "Campus (1/1)", rows: [{ name: "Reach after school", value: "done" }] });
  assert.deepEqual(zhViews[0], { type: "card", title: "\u6821\u56ed\uff081/1\uff09", rows: [{ name: "\u7b49\u5230\u653e\u5b66\u540e", value: "\u5b8c\u6210" }] });

  // Bundled simple world does not enable official.time and shows no time panel.
  const { start } = await loadWorld(mistHarbourFolder, "en");
  assert.ok(!start.plugins.includes("official.time"));
  const kernel = createKernel({ plugins: [storageSqlite(":memory:"), modelDemo(), ...gamePlugins], texts: officialTexts });
  const simple = await kernel.create({ id: "simple", ...start, first: undefined });
  await simple.resume();
  assert.ok(!(await simple.views()).some((v) => v.plugin === "official.time"));
});

test("player-callable time@1/now reads formatted clock and rules without creating a step", async () => {
  const { game, turn } = await setup({
    "official.time": {
      clock: {
        era: "Harbor Year", year: 2, month: 1, day: 5, weekday: 2, start: 1,
        months: [{ name: "Frost", days: 30 }],
        weekdays: ["Mon", "Tue", "Wed"],
        parts: ["Dawn", "Dusk"],
        rule: "The lighthouse lamp burns from Dusk until Dawn.",
      },
    },
  });
  const stepsBefore = game.steps().length;
  const now1 = await game.call("time@1/now", null);
  assert.ok(now1.ok, JSON.stringify(now1));
  assert.equal(game.steps().length, stepsBefore, "read method must not commit a step");
  assert.deepEqual(now1.value, {
    day: 5, part: "Dusk", days: 0, elapsed: 0, year: 2, month: "Frost", weekday: "Wed", era: "Harbor Year",
    formatted: "Harbor Year 2, Frost 5 (Wed), Dusk", parts: ["Dawn", "Dusk"],
    rule: "The lighthouse lamp burns from Dusk until Dawn.",
  });

  await turn("I walk to the jetty");
  const now2 = await game.call("time@1/now", null);
  assert.ok(now2.ok);
  assert.equal((now2.value as { formatted: string }).formatted, "Harbor Year 2, Frost 6 (Mon), Dawn");
});
