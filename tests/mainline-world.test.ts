import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createKernel, definePlugin, type Json } from "#kernel";
import { model } from "#contracts/model";
import { loadPlugins } from "../cli/plugins.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";

const { plugins: gamePlugins, texts: officialTexts } = await loadPlugins();

type Call = { name: string; input: Json };

async function setup(
  t: TestContext,
  settings: Record<string, Record<string, Json>>,
  options: { db?: string; plugins?: string[]; language?: string } = {},
) {
  const dir = options.db ? undefined : await mkdtemp(join(tmpdir(), "covel-b5-"));
  if (dir) t.after(() => rm(dir, { recursive: true }));
  const db = options.db ?? join(dir!, "games.db");
  const asked: { purpose: string; last: string; tools: string[] }[] = [];
  let next: { story: string; calls: Call[] } = { story: "It begins.", calls: [] };
  const makeModel = () =>
    definePlugin({ id: "test.model", scope: "host" }).provide(model, {
      async text({ purpose, messages, tools }) {
        asked.push({ purpose, last: messages.at(-1)!.text, tools: (tools ?? []).map((tool) => tool.name) });
        const judge = purpose === "judge";
        return { model: "test", text: judge ? "none" : next.story, toolCalls: judge ? next.calls.splice(0) : [], usage: { input: 0, cached: 0, output: 0 } };
      },
    });
  const makeKernel = () => createKernel({ plugins: [storageSqlite(db), makeModel(), ...gamePlugins], texts: officialTexts, random: () => 0.5 });
  const kernel = makeKernel();
  const plugins = options.plugins ?? ["official.narrator", "official.bookkeeper", "official.sheet", "official.plot"];
  const game = await kernel.create({ id: "g", plugins, main: "official.narrator", language: options.language ?? "en", settings });
  await game.resume();
  const viewsOf = async (target = game, language?: string, ...places: string[]) =>
    (await target.views())
      .filter((view) => places.length === 0 || places.includes(view.place))
      .map((view) => ({ plugin: view.plugin, place: view.place, block: target.render(view, language) }));
  return {
    db,
    kernel,
    makeKernel,
    game,
    asked,
    viewsOf,
    async turn(text: string, story: string, ...calls: Call[]) {
      next = { story, calls };
      asked.length = 0;
      const result = await game.call("main@1/respond", { text });
      assert.ok(result.ok, JSON.stringify(result));
      const of = (purpose: string) => asked.find((request) => request.purpose === purpose);
      return { narrator: of("narrate")?.last ?? "", judge: of("judge")?.last ?? "", tools: of("judge")?.tools ?? [] };
    },
  };
}

const sampleValues: Json = [
  { id: "hp", name: "Health", start: 20, min: 0, max: 20, health: true, rule: "Drops when hurt." },
  { id: "rot", name: "Fog-Rot", start: 0, min: 0, max: 100, forward: true, rule: "Only rises." },
  { id: "tide", name: "Tide", stages: ["low", "rising", "flood"], start: 0, forward: true, rule: "Time." },
  { id: "secret", name: "Secret Trust", start: 2, min: 0, max: 10, hidden: true, rule: "Hidden." },
];

test("sheet@1/set corrects visible numeric and staged values with validation, notifies plot and is hidden from models", async (t) => {
  const points: Json = [{ id: "flooded", if: { tide: ["flood"] }, tell: "The pier goes under." }];
  const { game, turn, viewsOf } = await setup(t, { "official.sheet": { values: sampleValues }, "official.plot": { points } });

  // Model never sees sheet@1/set as a tool and cannot call it.
  const first = await turn("I look", "Fog rolls in.", { name: "sheet@1/change", input: { id: "rot", by: 15 } });
  assert.ok(!first.tools.includes("sheet@1/set"));

  // Validation: unknown, hidden, wrong type, out-of-bounds, unknown stage all fail cleanly without storing a step.
  const before = game.steps().length;
  for (const [input, code] of [
    [{ id: "missing", value: 1 }, "not_found"],
    [{ id: "secret", value: 5 }, "not_found"],
    [{ id: "hp", value: "high" }, "invalid_input"],
    [{ id: "hp", value: -1 }, "invalid_input"],
    [{ id: "hp", value: 21 }, "invalid_input"],
    [{ id: "hp", value: 10.5 }, "invalid_input"],
    [{ id: "tide", value: 1 }, "invalid_input"],
    [{ id: "tide", value: "storm" }, "invalid_input"],
  ] as [Json, string][]) {
    const res = await game.call("sheet@1/set", input);
    assert.equal(res.ok, false, JSON.stringify(input));
    assert.equal(res.error.code, code, JSON.stringify(input));
  }
  assert.equal(game.steps().length, before);

  // No-op does not record an empty step.
  assert.ok((await game.call("sheet@1/set", { id: "hp", value: 20 })).ok);
  assert.equal(game.steps().length, before);

  // Manual correction works on status values, reverses forward-only mistakes, and triggers changes@1 listeners.
  assert.ok((await game.call("sheet@1/set", { id: "hp", value: 14 })).ok);
  assert.equal(game.render(game.steps().at(-1)!.shows[0]!, "en").type, "text");
  assert.deepEqual(game.render(game.steps().at(-1)!.shows[0]!, "en"), { type: "text", text: "Corrected Health: 14/20" });
  assert.deepEqual(game.render(game.steps().at(-1)!.shows[0]!, "zh-CN"), { type: "text", text: "已修正Health：14/20" });
  assert.deepEqual(game.render(game.steps().at(-1)!.shows[0]!, "ja"), { type: "text", text: "Healthを修正：14/20" });

  assert.ok((await game.call("sheet@1/set", { id: "rot", value: 5 })).ok, "manual correction can fix a forward-only value");
  assert.ok((await game.call("sheet@1/set", { id: "tide", value: "flood" })).ok);
  const after = await turn("I listen", "Water laps.");
  assert.match(after.narrator, /Health: 14\/20/);
  assert.match(after.narrator, /Fog-Rot: 5\/100/);
  assert.match(after.narrator, /Tide: flood/);
  assert.match(after.narrator, /The pier goes under\./, "changes@1 settled plot in the same step");

  const status = await viewsOf(game, "en", "status");
  assert.match(JSON.stringify(status), /"14\/20".*"5\/100".*"flood"/);
});

test("manual value correction survives undo, restart, second route, download and restore", async (t) => {
  const { game, kernel, makeKernel, viewsOf } = await setup(t, { "official.sheet": { values: sampleValues }, "official.plot": { points: [] } });
  const initialSeq = game.steps().at(-1)!.seq;

  assert.ok((await game.call("sheet@1/set", { id: "hp", value: 12 })).ok);
  assert.match(JSON.stringify(await viewsOf(game, "en", "status")), /"12\/20"/);

  // Restart from SQLite keeps the correction.
  const reopened = await makeKernel().open("g");
  assert.match(JSON.stringify(await viewsOf(reopened, "en", "status")), /"12\/20"/);

  // Undo reverts the manual step.
  assert.ok((await reopened.call("kernel@1/undo", null)).ok);
  assert.match(JSON.stringify(await viewsOf(reopened, "en", "status")), /"20\/20"/);

  // Second route from the initial step applies a different correction without losing the first branch.
  assert.ok((await reopened.call("kernel@1/goto", { step: initialSeq })).ok);
  assert.ok((await reopened.call("sheet@1/set", { id: "tide", value: "rising" })).ok);
  assert.match(JSON.stringify(await viewsOf(reopened, "en", "status")), /"20\/20".*"rising"/);
  assert.ok(reopened.allSteps().some((step) => step.call.name === "sheet@1/set" && JSON.stringify(step.call.input).includes('"hp"')));

  // Download and restore into a fresh copy preserves the corrected value and all branches.
  const saved = await kernel.save("g");
  const restored = await kernel.restore("g-copy", saved);
  assert.match(JSON.stringify(await viewsOf(restored, "en", "status")), /"20\/20".*"rising"/);
});

test("world rules and world values render as their own panels with manual actions, and stay quiet when unused", async (t) => {
  const values: Json = [
    { id: "hp", name: "Health", start: 20, min: 0, max: 20, health: true, rule: "Drops on harm." },
    { id: "council", name: "Council", start: -1, min: -1, max: 1, world: true, rule: "Political standing." },
    { id: "tide", name: "Tide", stages: ["Low", "High"], start: 0, world: true, rule: "Moves with sea." },
    { id: "secret", name: "Hidden", start: 0, min: 0, max: 5, hidden: true, world: true, rule: "Secret." },
  ];
  const rules: Json = [
    { id: "silence", name: "Silence", category: "Survival", text: "Loud noise draws fog beasts." },
    { id: "decree", name: "Tide-Seal Decree", text: "Unpermitted entry below is forbidden." },
  ];
  const { game, turn, viewsOf } = await setup(t, { "official.sheet": { values, rules }, "official.plot": { points: [] } });

  // World rules are told once at opening, not repeated, and not shown to the bookkeeper.
  const openingTalk = JSON.stringify(game.steps().flatMap((step) => step.changes).filter(({ plugin, key }) => plugin === "official.narrator" && key === "talk"));
  assert.match(openingTalk, /\[Survival\] Silence: Loud noise draws fog beasts\./);
  assert.match(openingTalk, /Tide-Seal Decree: Unpermitted entry below is forbidden\./);
  const firstTurn = await turn("I walk", "Quiet planks.");
  assert.equal(firstTurn.narrator, "[player] I walk", "world rules are not repeated after opening");
  assert.doesNotMatch(firstTurn.judge, /Loud noise draws fog beasts/);

  // Status holds player values only; panel holds separate World rules, World values, and adjust choices (no hidden values).
  const status = await viewsOf(game, "en", "status");
  assert.deepEqual(status, [
    { plugin: "official.sheet", place: "status", block: { type: "card", title: "State", rows: [{ name: "Health", value: "20/20", share: 1 }] } },
  ]);
  const panelEn = await viewsOf(game, "en", "panel");
  assert.deepEqual(panelEn, [
    {
      plugin: "official.sheet",
      place: "panel",
      block: {
        type: "card",
        title: "World rules",
        rows: [
          { name: "[Survival] Silence", value: "Loud noise draws fog beasts." },
          { name: "Tide-Seal Decree", value: "Unpermitted entry below is forbidden." },
        ],
      },
    },
    {
      plugin: "official.sheet",
      place: "panel",
      block: {
        type: "card",
        title: "World values",
        rows: [
          { name: "Council", value: "-1 (-1..1)", share: 0 },
          { name: "Tide", value: "Low" },
        ],
      },
    },
    {
      plugin: "official.sheet",
      place: "panel",
      block: {
        type: "choices",
        options: [
          { label: "Council +1 (0)", call: "sheet@1/set", input: { id: "council", value: 0 } },
          { label: "Tide: High", call: "sheet@1/set", input: { id: "tide", value: "High" } },
        ],
      },
    },
  ]);

  // Translations work for zh-CN and ja.
  const panelZh = await viewsOf(game, "zh-CN", "panel");
  assert.equal(panelZh[0]!.block.type === "card" && panelZh[0]!.block.title, "世界规则");
  assert.equal(panelZh[1]!.block.type === "card" && panelZh[1]!.block.title, "世界数值");
  const panelJa = await viewsOf(game, "ja", "panel");
  assert.equal(panelJa[0]!.block.type === "card" && panelJa[0]!.block.title, "世界のルール");
  assert.equal(panelJa[1]!.block.type === "card" && panelJa[1]!.block.title, "世界の数値");

  // Invoking the panel choice executes sheet@1/set as a step and refreshes available bounds/stage options.
  const choice = panelEn[2]!.block.type === "choices" ? panelEn[2]!.block.options[0]! : assert.fail("expected choices");
  assert.ok((await game.call(choice.call, choice.input)).ok);
  const afterAdjust = await viewsOf(game, "en", "panel");
  const choicesAfter = afterAdjust[2]!.block;
  assert.equal(choicesAfter.type, "choices");
  assert.deepEqual(
    choicesAfter.options.map((o) => o.label),
    ["Council -1 (-1)", "Council +1 (1)", "Tide: High"],
  );

  // Quiet when unused: rules-only has no World values/status; values-without-world has no panel tab at all.
  const rulesOnly = await setup(t, { "official.sheet": { rules: [{ id: "r1", name: "Curfew", text: "Doors shut at dusk." }] }, "official.plot": { points: [] } });
  assert.deepEqual(await rulesOnly.viewsOf(rulesOnly.game, "en", "status"), []);
  assert.equal((await rulesOnly.viewsOf(rulesOnly.game, "en", "panel")).length, 1);

  const simple = await setup(t, { "official.sheet": { values: [sampleValues[0]!] }, "official.plot": { points: [] } });
  assert.deepEqual(await simple.viewsOf(simple.game, "en", "panel"), []);

  // Disabling official.sheet leaves the game playable and withdraws rules cleanly; undo brings them back.
  assert.ok((await game.call("kernel@1/change", { off: ["official.sheet"] })).ok);
  assert.deepEqual(await viewsOf(game, "en", "status", "panel"), []);
  const withoutSheet = await turn("I continue", "Still going.");
  assert.match(withoutSheet.narrator, /No longer true:/);
  assert.ok((await game.call("kernel@1/undo", null)).ok);
  assert.ok((await game.call("kernel@1/undo", null)).ok);
  assert.equal((await viewsOf(game, "en", "panel")).length, 3);
});

