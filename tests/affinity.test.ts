import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { createKernel, defineContract, definePlugin, every, type Json } from "#kernel";
import { changes } from "#contracts/changes";
import { model } from "#contracts/model";
import { readValues, values } from "#contracts/values";
import { loadPlugins } from "../cli/plugins.ts";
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
  settings: Record<string, Record<string, Json>>,
  {
    language = "en",
    plugins = ["official.narrator", "official.bookkeeper", "official.sheet", "official.plot", "official.checks"],
    games = ":memory:",
  }: { language?: string; plugins?: string[]; games?: string } = {},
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
  const makeKernel = () => createKernel({ plugins: [storageSqlite(games), scripted, spy, ...gamePlugins], texts: officialTexts, random: () => 0.5 });
  const kernel = makeKernel();
  const game = await kernel.create({
    id: "g",
    main: "official.narrator",
    language,
    plugins,
    origin: { world: "mist-harbour", extensions: [] },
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
