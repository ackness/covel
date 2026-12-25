import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { z } from "zod";
import { createKernel, defineContract, definePlugin, every, fail, type Json } from "#kernel";
import { changes } from "#contracts/changes";
import { model } from "#contracts/model";
import { sheet } from "#contracts/sheet";
import { readValues, values } from "#contracts/values";
import { checkPack } from "../cli/check.ts";
import { findPacks, worldsFolder } from "../cli/packs.ts";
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
  settings: Record<string, Record<string, Json>>,
  {
    language = "en",
    plugins = ["official.narrator", "official.bookkeeper", "official.sheet", "official.plot", "official.checks"],
    games = ":memory:",
    onStore,
  }: { language?: string; plugins?: string[]; games?: string; onStore?: (close: () => void) => void } = {},
) {
  const asked: { purpose: string; messages: { role: string; text: string }[] }[] = [];
  const announced: { id: string; before: number | string; now: number | string }[] = [];
  let next: { story: string; calls: Call[] } = { story: "It begins.", calls: [] };
  const scripted = definePlugin({ id: "test.model", scope: "host" }).provide(model, {
    async text({ purpose, messages }) {
      asked.push({ purpose, messages: structuredClone(messages) });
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
    return createKernel({ plugins: [store, scripted, spy, ...gamePlugins], texts: officialTexts, random: () => 0.5 });
  };
  const kernel = makeKernel();
  const game = await kernel.create({
    id: "g",
    main: "official.narrator",
    language,
    plugins,
    origin: { world: "mistport", extensions: [] },
    settings: {
      ...(plugins.includes("official.plot") ? { "official.plot": { points: [] } } : {}),
      ...settings,
    },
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
    async turn(text: string, story = "You talk.", ...calls: Call[]) {
      next = { story, calls };
      asked.length = 0;
      announced.length = 0;
      const res = await game.call("main@1/respond", { text });
      assert.ok(res.ok, JSON.stringify(res));
      return {
        narrator: asked.find((r) => r.purpose === "narrate")?.messages ?? [],
        judge: asked.find((r) => r.purpose === "judge")?.messages ?? [],
        messages: game.steps().at(-1)!.shows.slice(1).map((s) => game.render(s, language)).map((b) => (b.type === "text" ? b.text : "")),
      };
    },
    views: async (place: "status" | "panel", lang = language) =>
      (await game.views()).filter((v) => v.place === place).map((v) => game.render(v, lang)),
  };
}

test("default affinity levels match V1 thresholds, expose score and .level via values@1, and drive plot and checks", async () => {
  const sheetValues: Json = [
    { id: "haruka", name: "Haruka", person: true, start: 0, min: -100, max: 100, rule: "Routine +1..5; major +-20." },
    { id: "graham", name: "Graham Pike", person: true, start: -20, min: -100, max: 100, rule: "Drops on distrust." },
  ];
  const points: Json = [
    { id: "friend", quest: "Haruka", goal: "Become Friendly with Haruka", if: { "haruka.level": ["Friendly", "Close", "Devoted"] } },
  ];
  const harder: Json = [
    { id: "cold-graham", kinds: ["persuade"], if: { "graham.level": ["Cold", "Hostile"] }, reason: "Graham Pike (Cold)" },
  ];
  const { game, read, turn, announced, asked } = await setup({
    "official.sheet": { values: sheetValues },
    "official.plot": { points },
    "official.checks": { harder },
  });

  // System prompt stays clean; narrator hears initial affinity in newest opening message only.
  const firstNarrate = asked.find((r) => r.purpose === "narrate")!.messages;
  assert.doesNotMatch(firstNarrate[0]!.text, /Haruka/);
  assert.match(firstNarrate.at(-1)!.text, /Haruka: Neutral \(0, -100\.\.100\)/);
  assert.deepEqual(await read(), { haruka: 0, "haruka.level": "Neutral", graham: -20, "graham.level": "Cold" });

  // Verify every V1 threshold boundary via sheet@1/set.
  for (const [score, expected] of [
    [-100, "Hostile"], [-60, "Hostile"], [-59, "Cold"], [-20, "Cold"],
    [-19, "Neutral"], [0, "Neutral"], [19, "Neutral"],
    [20, "Friendly"], [59, "Friendly"], [60, "Close"], [84, "Close"], [85, "Devoted"], [100, "Devoted"],
  ] as [number, string][]) {
    assert.ok((await game.call("sheet@1/set", { id: "haruka", value: score })).ok);
    assert.equal((await read())["haruka.level"], expected, `score ${score}`);
  }
  assert.ok((await game.call("sheet@1/set", { id: "haruka", value: 15 })).ok);

  // Crossing Neutral -> Friendly fires both numeric and .level changes@1 and settles plot point.
  const t1 = await turn("I help Haruka", "She smiles.", { name: "sheet@1/change", input: { id: "haruka", by: 10 } });
  assert.deepEqual(announced, [
    { id: "haruka", before: 15, now: 25 },
    { id: "haruka.level", before: "Neutral", now: "Friendly" },
  ]);
  assert.match(t1.judge.at(-1)!.text, /Hostile > Cold > Neutral > Friendly > Close > Devoted/);
  assert.match(t1.judge.at(-1)!.text, /- haruka: Neutral \(15, -100\.\.100\)/);

  // Next turn preserves prompt prefix and sends only the updated fact; Cold Graham makes persuade harder via values@1!
  const t2 = await turn(
    "I ask Graham for the key",
    "Graham frowns as you press your case.",
    { name: "check@1/attempt", input: { what: "convince Graham", difficulty: "normal", kind: "persuade" } },
  );
  assert.deepEqual(t2.narrator.slice(0, t1.narrator.length), t1.narrator);
  assert.match(t2.narrator.at(-1)!.text, /Haruka: Friendly \(25, -100\.\.100\)/);
  const checkShows = game.steps().at(-2)!.shows.map((s) => game.render(s));
  assert.match(JSON.stringify(checkShows), /Graham Pike \(Cold\)/, "checks reads graham.level through values@1");
});

test("custom affinity levels work and invalid person/level schemas are refused", async () => {
  const custom: Json = [
    {
      id: "su-yao",
      name: "Su Yao",
      person: true,
      start: 1,
      min: 0,
      max: 10,
      levels: [
        { min: 0, name: "Wary" },
        { min: 3, name: "Guarded" },
        { min: 7, name: "Trusted" },
      ],
      rule: "Rises when keeping her secret.",
    },
  ];
  const { read, turn } = await setup({ "official.sheet": { values: custom } });
  assert.deepEqual(await read(), { "su-yao": 1, "su-yao.level": "Wary" });
  const t1 = await turn("I guard her letter", "She nods.", { name: "sheet@1/change", input: { id: "su-yao", by: 6 } });
  assert.deepEqual(await read(), { "su-yao": 7, "su-yao.level": "Trusted" });
  assert.match(t1.judge.at(-1)!.text, /Wary 0 \| Guarded 3 \| Trusted 7/);

  // Invalid configurations refused cleanly.
  for (const bad of [
    [{ id: "a", name: "A", person: true, health: true, start: 5, min: 0, max: 10, rule: "r" }],
    [{ id: "a", name: "A", person: true, world: true, start: 5, min: 0, max: 10, rule: "r" }],
    [{ id: "a", name: "A", person: true, world: true, stages: ["Low", "High"], start: 0, rule: "r" }],
    [{ id: "a", name: "A", person: true, start: 0, min: 0, max: 10, levels: [{ min: 1, name: "Low" }], rule: "r" }],
    [{ id: "a", name: "A", person: true, start: 0, min: 0, max: 10, levels: [{ min: 0, name: "A" }, { min: 0, name: "B" }], rule: "r" }],
    [{ id: "a", name: "A", person: true, start: 0, min: 0, max: 10, levels: [{ min: 0, name: "A" }, { min: 11, name: "B" }], rule: "r" }],
    [{ id: "a", name: "A", person: true, start: 0, min: 0, max: 10, levels: [{ min: 0, name: "Same" }, { min: 5, name: "Same" }], rule: "r" }],
    [
      { id: "a", name: "A", person: true, start: 0, min: 0, max: 10, rule: "r" },
      { id: "a.level", name: "Clash", start: 0, min: 0, max: 10, rule: "r" },
    ],
  ] as Json[]) {
    await assert.rejects(setup({ "official.sheet": { values: bad } }), { code: "invalid_input" });
  }
});

test("unified Affinity panel and story change notices render cleanly across languages and keep hidden people secret", async () => {
  const sheetValues: Json = [
    { id: "hp", name: "Health", start: 20, min: 0, max: 20, health: true, rule: "Drops on harm." },
    { id: "haruka", name: "Haruka", person: true, start: 15, min: -100, max: 100, rule: "Kindness raises it." },
    { id: "mio", name: "Mio", person: true, stages: ["Stranger", "Acquaintance", "Friend"], start: 1, rule: "Shared tasks." },
    { id: "spy", name: "Secret Informant", person: true, hidden: true, start: 0, min: -100, max: 100, rule: "Hidden." },
  ];
  const { game, turn, views } = await setup({ "official.sheet": { values: sheetValues } });

  // Status holds only Health; Affinity card holds all visible people (never hidden spy), localized per reader.
  assert.deepEqual(await views("status", "en"), [
    { type: "card", title: "State", rows: [{ name: "Health", value: "20/20", share: 1 }] },
  ]);
  assert.deepEqual(await views("panel", "en"), [
    {
      type: "card",
      title: "Affinity",
      rows: [
        { name: "Haruka", value: "Neutral (15)", share: 0.575 },
        { name: "Mio", value: "Acquaintance", share: 0.5 },
      ],
    },
  ]);
  assert.deepEqual(await views("panel", "zh-CN"), [
    {
      type: "card",
      title: "\u597d\u611f",
      rows: [
        { name: "Haruka", value: "\u4e2d\u7acb\uff0815\uff09", share: 0.575 },
        { name: "Mio", value: "Acquaintance", share: 0.5 },
      ],
    },
  ]);
  assert.deepEqual(await views("panel", "ja"), [
    {
      type: "card",
      title: "\u597d\u611f\u5ea6",
      rows: [
        { name: "Haruka", value: "\u4e2d\u7acb\uff0815\uff09", share: 0.575 },
        { name: "Mio", value: "Acquaintance", share: 0.5 },
      ],
    },
  ]);

  // Same-level change shows score and level; hidden spy change stays completely silent!
  const same = await turn(
    "I greet Haruka",
    "She waves.",
    { name: "sheet@1/change", input: { id: "haruka", by: 3 } },
    { name: "sheet@1/change", input: { id: "spy", by: 30 } },
  );
  assert.deepEqual(same.messages, ["Affinity \u00b7 Haruka +3 (18, Neutral)"]);

  // Level-up and staged move show crisp level transition arrows; level-down shows drop transition.
  const up = await turn(
    "I finish the task with both of them",
    "They thank you warmly.",
    { name: "sheet@1/change", input: { id: "haruka", by: 7 } },
    { name: "sheet@1/move", input: { id: "mio", to: "Friend" } },
  );
  assert.deepEqual(up.messages, [
    "Affinity \u00b7 Haruka +7 (Neutral \u2192 Friendly)",
    "Affinity \u00b7 Mio: Acquaintance \u2192 Friend",
  ]);
  const zhNotices = game.steps().at(-1)!.shows.slice(1).map((s) => game.render(s, "zh-CN"));
  assert.deepEqual(zhNotices, [
    { type: "text", text: "\u597d\u611f \u00b7 Haruka +7\uff08Neutral \u2192 Friendly\uff09" },
    { type: "text", text: "\u597d\u611f \u00b7 Mio\uff1aAcquaintance \u2192 Friend" },
  ]);

  const down = await turn("I break my promise", "Haruka steps back.", { name: "sheet@1/change", input: { id: "haruka", by: -10 } });
  assert.deepEqual(down.messages, ["Affinity \u00b7 Haruka -10 (Friendly \u2192 Neutral)"]);

  // Manual sheet@1/set refuses hidden person and emits corrected_level when crossing a level.
  assert.equal((await game.call("sheet@1/set", { id: "spy", value: 10 })).ok, false);
  assert.ok((await game.call("sheet@1/set", { id: "haruka", value: 60 })).ok);
  assert.deepEqual(game.render(game.steps().at(-1)!.shows[0]!, "en"), {
    type: "text",
    text: "Corrected Haruka: Close (60, -100..100) (Neutral \u2192 Close)",
  });

  // Adding a newly met person mid-game reveals them in the Affinity panel, and undo hides them again.
  assert.ok(
    (await game.call("kernel@1/change", {
      add: { "official.sheet": { values: [{ id: "ren", name: "Ren", person: true, start: 20, min: -100, max: 100, rule: "Trust." }] } },
    })).ok,
  );
  assert.match(JSON.stringify(await views("panel", "en")), /"name":"Ren","value":"Friendly \(20\)"/);
  assert.ok((await game.call("kernel@1/undo", null)).ok);
  assert.doesNotMatch(JSON.stringify(await views("panel", "en")), /"Ren"/);
});

test("affinity survives undo, second route, restart, download/restore, plugin off, bilingual checkPack, and leaves simple worlds unchanged", async (t) => {
  const clean = cleanup(t);
  const dir = await mkdtemp(join(tmpdir(), "covel-b2-"));
  clean.dir(dir);
  const games = join(dir, "games.db");
  const sheetValues: Json = [
    { id: "haruka", name: "Haruka", person: true, start: 10, min: -100, max: 100, rule: "Kindness." },
  ];
  const points: Json = [{ id: "bond", quest: "Bond", goal: "Reach Friendly", if: { "haruka.level": ["Friendly"] } }];
  const { kernel, makeKernel, game, read, turn, views } = await setup(
    { "official.sheet": { values: sheetValues }, "official.plot": { points } },
    { games, onStore: clean.add },
  );

  await turn("I chat with Haruka", "Warm talk.", { name: "sheet@1/change", input: { id: "haruka", by: 5 } });
  const afterStep1 = game.steps().at(-1)!.seq;
  assert.deepEqual(await read(), { haruka: 15, "haruka.level": "Neutral" });

  await turn("I help Haruka", "She smiles.", { name: "sheet@1/change", input: { id: "haruka", by: 10 } });
  assert.deepEqual(await read(), { haruka: 25, "haruka.level": "Friendly" });

  // Restart from SQLite keeps score and level.
  const reopened = await makeKernel().open("g");
  assert.deepEqual(await read(reopened), { haruka: 25, "haruka.level": "Friendly" });

  // Download and restore into a fresh game preserves affinity.
  const restored = await restore(makeKernel(), findPacks(), await save(kernel, "g"));
  assert.deepEqual(await read(restored), { haruka: 25, "haruka.level": "Friendly" });

  // Undo reverts score, level, and plot completion.
  assert.ok((await game.call("kernel@1/undo", null)).ok);
  assert.deepEqual(await read(), { haruka: 15, "haruka.level": "Neutral" });

  // Second route via goto diverges cleanly.
  assert.ok((await game.call("kernel@1/goto", { step: afterStep1 })).ok);
  await turn("I argue with Haruka", "She turns cold.", { name: "sheet@1/change", input: { id: "haruka", by: -40 } });
  assert.deepEqual(await read(), { haruka: -25, "haruka.level": "Cold" });

  // Switching official.sheet off removes Affinity panel and story continues cleanly.
  assert.ok((await game.call("kernel@1/change", { off: ["official.sheet"] })).ok);
  assert.equal((await views("panel", "en")).filter((b) => b.type === "card" && b.title === "Affinity").length, 0);
  await turn("I walk away", "Quiet street.");

  // Bilingual pack with custom affinity levels passes checkPack in en and zh.
  const packsRoot = join(dir, "packs");
  const folder = join(packsRoot, "academy");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "values.en.json"), JSON.stringify([
    {
      id: "haruka", name: "Haruka", person: true, start: 0, min: -100, max: 100,
      levels: [{ min: -100, name: "Cold" }, { min: 0, name: "Neutral" }, { min: 20, name: "Friendly" }],
      rule: "Kindness raises affinity.",
    },
  ]));
  await writeFile(join(folder, "values.zh.json"), JSON.stringify([
    {
      id: "haruka", name: "\u9065", person: true, start: 0, min: -100, max: 100,
      levels: [{ min: -100, name: "\u51b7\u6de1" }, { min: 0, name: "\u4e2d\u7acb" }, { min: 20, name: "\u53cb\u5584" }],
      rule: "\u5584\u610f\u4f1a\u63d0\u5347\u597d\u611f\u3002",
    },
  ]));
  await writeFile(join(folder, "plot.en.json"), JSON.stringify([
    { id: "warm", quest: "Campus", goal: "Become Friendly", if: { "haruka.level": ["Friendly"] } },
  ]));
  await writeFile(join(folder, "plot.zh.json"), JSON.stringify([
    { id: "warm", quest: "\u6821\u56ed", goal: "\u53d8\u5f97\u53cb\u5584", if: { "haruka.level": ["\u53cb\u5584"] } },
  ]));
  await writeFile(join(folder, "world.json"), JSON.stringify({
    title: { en: "Academy", zh: "\u5b66\u56ed" },
    main: "official.narrator",
    plugins: ["official.narrator", "official.sheet", "official.plot"],
    settings: {
      "official.narrator": { world: "Campus." },
      "official.sheet": { values: { file: { en: "values.en.json", zh: "values.zh.json" } } },
      "official.plot": { points: { file: { en: "plot.en.json", zh: "plot.zh.json" } } },
    },
  }));
  const checked = await checkPack(findPacks({ packs: packsRoot }), folder);
  assert.deepEqual(checked.problems, []);
  assert.deepEqual(checked.games.map((g) => g.id), ["academy-en", "academy-zh"]);

  // Simple fixture mist-harbour and mistport remain completely unchanged (no Affinity card).
  for (const [name, folder] of [["mist-harbour", mistHarbourFolder], ["mistport", join(worldsFolder, "mistport")]] as const) {
    const { start } = await loadWorld(folder, "en");
    const app = createKernel({ plugins: [storageSqlite(":memory:"), modelDemo(), ...gamePlugins], texts: officialTexts });
    const w = await app.create({ id: name, ...start, first: undefined });
    await w.resume();
    const rendered = (await w.views()).map((v) => w.render(v, "en"));
    assert.ok(!rendered.some((b) => b.type === "card" && b.title === "Affinity"), `${name} should have no Affinity card`);
  }
});

test("reentrant plot rewards dispatch changes@1 in write order, empty levels return invalid_input, and >100 affinity rows chunk cleanly", async () => {
  // 1. Empty levels array returns clean invalid_input instead of throwing a native TypeError.
  await assert.rejects(
    setup({
      "official.sheet": {
        values: [{ id: "haruka", name: "Haruka", person: true, start: 0, min: 0, max: 100, levels: [], rule: "Trust." }],
      },
    }),
    { code: "invalid_input" },
  );

  // 2. Reentrant sheet change inside plot reward dispatches in exact write order to later changes@1 listeners.
  const observed: { id: string; before: number | string; now: number | string }[] = [];
  const spy = definePlugin({ id: "test.change-spy" }).provide(changes, {
    async changed(ev) {
      observed.push(ev);
      return null;
    },
  });
  const spyKernel = createKernel({
    plugins: [storageSqlite(":memory:"), modelDemo(), ...gamePlugins, spy],
    texts: officialTexts,
  });
  const spyGame = await spyKernel.create({
    id: "reentrant",
    main: "official.narrator",
    plugins: ["official.narrator", "official.sheet", "official.plot", "test.change-spy"],
    settings: {
      "official.sheet": {
        values: [
          {
            id: "haruka",
            name: "Haruka",
            person: true,
            start: 0,
            min: 0,
            max: 100,
            levels: [{ min: 0, name: "Neutral" }, { min: 25, name: "Friendly" }, { min: 60, name: "Close" }],
            rule: "Affinity.",
          },
        ],
      },
      "official.plot": {
        points: [{ id: "bonus", hidden: true, if: { haruka: { min: 30 } }, rewards: [{ value: "haruka", by: 40 }] }],
      },
    },
  });
  await spyGame.resume();
  observed.length = 0;
  assert.ok((await spyGame.call("sheet@1/set", { id: "haruka", value: 30 })).ok);
  assert.deepEqual(observed, [
    { id: "haruka", before: 0, now: 30 },
    { id: "haruka.level", before: "Neutral", now: "Friendly" },
    { id: "haruka", before: 30, now: 70 },
    { id: "haruka.level", before: "Friendly", now: "Close" },
  ]);
  const finalCard = (await spyGame.views()).map((v) => spyGame.render(v, "en")).find((b) => b.type === "card" && b.title === "Affinity");
  assert.ok(finalCard && finalCard.type === "card" && finalCard.rows[0]?.value === "Close (70)");

  // 3. 100 -> 101 affinity people chunk cleanly across panel cards without failing game.views().
  const makePeople = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
      id: `p-${i}`, name: `Person ${i + 1}`, person: true, start: 0, min: 0, max: 100, rule: "Bond.",
    }));
  const at100 = await setup({ "official.sheet": { values: makePeople(100) } });
  const cards100 = (await at100.views("panel", "en")).filter((b) => b.type === "card" && b.title === "Affinity");
  assert.equal(cards100.length, 1);
  assert.equal(cards100[0]!.type === "card" ? cards100[0]!.rows.length : 0, 100);

  // Dynamically growing from 100 to 101 splits into [100, 1].
  assert.ok(
    (await at100.game.call("kernel@1/change", {
      add: { "official.sheet": { values: [{ id: "p-100", name: "Person 101", person: true, start: 0, min: 0, max: 100, rule: "Bond." }] } },
    })).ok,
  );
  const cards101 = (await at100.views("panel", "en")).filter((b) => b.type === "card" && b.title === "Affinity");
  assert.deepEqual(
    cards101.map((b) => (b.type === "card" ? b.rows.length : 0)),
    [100, 1],
  );
});

test("rolled-back child writes never fire changes@1 listeners and ping-pong listener loops abort and roll back cleanly", async () => {
  // 1. Sub-plugin mutates y -> 1 then throws; x listener catches it -> y listener must NEVER see y=1 or grant rewards.
  const boomContract = defineContract("boom@1", {
    methods: { run: { input: z.null(), output: z.null(), effect: "write" } },
  });
  const subBoom = definePlugin({ id: "test.sub-boom", uses: { sheet } }).provide(boomContract, {
    async run(_, ctx) {
      await ctx.use.sheet.change({ id: "y", by: 1 });
      throw fail("conflict", "sub failed after write");
    },
  });
  const observed: { id: string; before: number | string; now: number | string }[] = [];
  const catcher = definePlugin({ id: "test.catcher", uses: { boom: boomContract } }).provide(changes, {
    async changed(ev, ctx) {
      observed.push(ev);
      if (ev.id === "x" && ev.now === 1) {
        try {
          await ctx.use.boom.run(null);
        } catch {}
      }
      return null;
    },
  });
  const rewardWatcher = definePlugin({ id: "test.reward-watcher" }).provide(changes, {
    async changed(ev) {
      if (ev.id === "y") observed.push({ id: "watcher-y", before: ev.before, now: ev.now });
      return null;
    },
  });
  const k1 = createKernel({
    plugins: [storageSqlite(":memory:"), modelDemo(), ...gamePlugins, subBoom, catcher, rewardWatcher],
    texts: officialTexts,
  });
  const g1 = await k1.create({
    id: "rollback-notify",
    main: "official.narrator",
    plugins: ["official.narrator", "official.sheet", "official.plot", "test.sub-boom", "test.catcher", "test.reward-watcher"],
    settings: {
      "official.sheet": {
        values: [
          { id: "x", name: "X", start: 0, min: 0, max: 10, rule: "X." },
          { id: "y", name: "Y", start: 0, min: 0, max: 10, rule: "Y." },
        ],
      },
      "official.plot": {
        points: [{ id: "y-hit", quest: "Secret", goal: "Hit Y", if: { y: { min: 1 } } }],
      },
    },
  });
  await g1.resume();
  observed.length = 0;
  assert.ok((await g1.call("sheet@1/set", { id: "x", value: 1 })).ok);
  assert.deepEqual(observed, [{ id: "x", before: 0, now: 1 }]);
  const questAfter = await g1.call("plot@1/search", { status: "done" });
  assert.ok(questAfter.ok);
  assert.deepEqual(questAfter.value, [], "rolled-back y=1 must not complete plot quest");

  // 2. Alternating 0 <-> 1 ping-pong listener hits sheet loop guard and rolls back the entire step.
  let pings = 0;
  const looper = definePlugin({ id: "test.ping-pong", uses: { sheet } }).provide(changes, {
    async changed(ev, ctx) {
      if (ev.id !== "score") return null;
      pings += 1;
      if (pings > 60) return null; // safety cap in test
      await ctx.use.sheet.change({ id: "score", by: ev.now === 1 ? -1 : 1 });
      return null;
    },
  });
  const k2 = createKernel({
    plugins: [storageSqlite(":memory:"), modelDemo(), ...gamePlugins, looper],
    texts: officialTexts,
  });
  const g2 = await k2.create({
    id: "loop-guard",
    main: "official.narrator",
    plugins: ["official.narrator", "official.sheet", "test.ping-pong"],
    settings: {
      "official.sheet": { values: [{ id: "score", name: "Score", start: 0, min: 0, max: 10, rule: "Score." }] },
    },
  });
  await g2.resume();
  const stepsBefore = g2.steps().length;
  const loopRes = await g2.call("sheet@1/set", { id: "score", value: 1 });
  assert.equal(loopRes.ok, false);
  assert.equal(loopRes.error.code, "internal");
  assert.match(loopRes.error.message, /circle/);
  assert.ok(pings <= 35, `expected loop guard to halt well before 60, ran ${pings}`);
  assert.equal(g2.steps().length, stepsBefore, "loop overflow must roll back the whole step");
});
