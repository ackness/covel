import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createKernel, definePlugin, type Json } from "#kernel";
import { model } from "#contracts/model";
import { checkPack } from "../cli/check.ts";
import { findPacks } from "../cli/packs.ts";
import { mistHarbourFolder } from "./fixtures.ts";
import { loadPlugins } from "../cli/plugins.ts";
import { loadWorld } from "../cli/program.ts";
import { modelDemo } from "../plugins/model-demo/index.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";
import { createWeb } from "../web/server.ts";
import { cleanup } from "./cleanup.ts";

const { plugins: gamePlugins, texts: officialTexts } = await loadPlugins();

type Call = { name: string; input: Json };

async function setup(
  t: TestContext,
  settings: Record<string, Record<string, Json>>,
  options: { db?: string; plugins?: string[]; language?: string } = {},
) {
  const clean = cleanup(t);
  const dir = options.db ? undefined : await mkdtemp(join(tmpdir(), "covel-b5-"));
  if (dir) clean.dir(dir);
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
  const makeKernel = () => {
    const sq = storageSqlite(db);
    clean.add(() => sq.close());
    return createKernel({ plugins: [sq, makeModel(), ...gamePlugins], texts: officialTexts, random: () => 0.5 });
  };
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
  assert.deepEqual(game.render(game.steps().at(-1)!.shows[0]!, "zh-CN"), { type: "text", text: "\u5df2\u4fee\u6b63Health\uff1a14/20" });
  assert.deepEqual(game.render(game.steps().at(-1)!.shows[0]!, "ja"), { type: "text", text: "Health\u3092\u4fee\u6b63\uff1a14/20" });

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
        type: "form",
        inline: true,
        call: "sheet@1/set",
        input: { id: "council" },
        fields: [{ kind: "number", name: "value", label: "Council", value: -1, min: -1, max: 1, step: 1 }],
        submit: "Apply",
      },
    },
    {
      plugin: "official.sheet",
      place: "panel",
      block: {
        type: "form",
        inline: true,
        call: "sheet@1/set",
        input: { id: "tide" },
        fields: [{ kind: "select", name: "value", label: "Tide", value: "Low", options: [{ value: "Low", label: "Low" }, { value: "High", label: "High" }] }],
        submit: "Apply",
      },
    },
  ]);

  // Translations work for zh-CN and ja.
  const panelZh = await viewsOf(game, "zh-CN", "panel");
  assert.equal(panelZh[0]!.block.type === "card" && panelZh[0]!.block.title, "\u4e16\u754c\u89c4\u5219");
  assert.equal(panelZh[1]!.block.type === "card" && panelZh[1]!.block.title, "\u4e16\u754c\u6570\u503c");
  assert.equal(panelZh[2]!.block.type === "form" && panelZh[2]!.block.submit, "\u5e94\u7528");
  const panelJa = await viewsOf(game, "ja", "panel");
  assert.equal(panelJa[0]!.block.type === "card" && panelJa[0]!.block.title, "\u4e16\u754c\u306e\u30eb\u30fc\u30eb");
  assert.equal(panelJa[1]!.block.type === "card" && panelJa[1]!.block.title, "\u4e16\u754c\u306e\u6570\u5024");
  assert.equal(panelJa[2]!.block.type === "form" && panelJa[2]!.block.submit, "\u9069\u7528");

  // Invoking the panel form executes sheet@1/set as a step and updates the form's current value cleanly.
  const councilForm = panelEn[2]!.block.type === "form" ? panelEn[2]!.block : assert.fail("expected form");
  assert.ok((await game.call(councilForm.call, { ...councilForm.input, value: 0 })).ok);
  const afterAdjust = await viewsOf(game, "en", "panel");
  const formAfter = afterAdjust[2]!.block;
  assert.equal(formAfter.type, "form");
  assert.equal(formAfter.fields[0]!.kind === "number" && formAfter.fields[0]!.value, 0);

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
  assert.equal((await viewsOf(game, "en", "panel")).length, 4);
});

test("plot shows the current main-line stage, advances cleanly, stays quiet without stages, and handles undo/disable", async (t) => {
  const points: Json = [
    { id: "act-1", stage: "Three-Stroke Warning", about: "Choose your first lead on the pier." },
    { id: "act-2", stage: "The Deep-Ebb Window", about: "Preserve evidence before the flood.", after: ["act-1"], if: { tide: ["flood"] }, tell: "Force hard priorities before the water returns." },
    { id: "act-3a", stage: "Expose the Truth", after: ["act-2"], when: "The player goes public.", cancels: ["act-3b"] },
    { id: "act-3b", stage: "Seal the Door", after: ["act-2"], when: "The player seals the door.", cancels: ["act-3a"] },
    { id: "q1", quest: "Half-Letter", goal: "Read the letter", when: "The player reads it." },
  ];
  const { game, kernel, makeKernel, turn, viewsOf } = await setup(t, { "official.sheet": { values: sampleValues }, "official.plot": { points } });

  // Opening settles act-1; main-line card appears before quests without spoiling future stages.
  const startPanel = (await viewsOf(game, "en", "panel")).filter((item) => item.plugin === "official.plot");
  assert.deepEqual(startPanel, [
    {
      plugin: "official.plot",
      place: "panel",
      block: {
        type: "card",
        title: "Main line (1/4)",
        text: "Choose your first lead on the pier.",
        rows: [{ name: "Three-Stroke Warning", value: "current", share: 0.25 }],
      },
    },
    {
      plugin: "official.plot",
      place: "panel",
      block: {
        type: "card",
        title: "Half-Letter (0/1)",
        rows: [{ name: "Read the letter", value: "open" }],
      },
    },
  ]);
  const zhCard = (await viewsOf(game, "zh-CN", "panel")).find((item) => item.plugin === "official.plot")!.block;
  assert.equal(zhCard.type === "card" && zhCard.title, "\u4e3b\u7ebf\uff081/4\uff09");
  const jaCard = (await viewsOf(game, "ja", "panel")).find((item) => item.plugin === "official.plot")!.block;
  assert.equal(jaCard.type === "card" && jaCard.title, "\u30e1\u30a4\u30f3\u30e9\u30a4\u30f3\uff081/4\uff09");

  // Value change (via manual sheet@1/set) advances the main line to act-2 in the same step and updates narrator facts.
  const beforeAct2 = game.steps().at(-1)!.seq;
  assert.ok((await game.call("sheet@1/set", { id: "tide", value: "flood" })).ok);
  const stepTexts = game.steps().at(-1)!.shows.map((shown) => game.render(shown, "en"));
  assert.deepEqual(stepTexts, [
    { type: "text", text: "Corrected Tide: flood" },
    { type: "text", text: "Main line: The Deep-Ebb Window" },
  ]);
  const act2Panel = (await viewsOf(game, "en", "panel")).find((item) => item.plugin === "official.plot")!;
  assert.deepEqual(act2Panel.block, {
    type: "card",
    title: "Main line (2/4)",
    text: "Preserve evidence before the flood.",
    rows: [
      { name: "Three-Stroke Warning", value: "done" },
      { name: "The Deep-Ebb Window", value: "current", share: 0.5 },
    ],
  });

  // Model-judged stage advances to act-3a and cancels act-3b so total becomes 3/3.
  const turn2 = await turn("I publish the notes", "News spreads.", { name: "plot@1/happened", input: { id: "act-3a" } });
  assert.match(turn2.narrator, /Current main-line stage: The Deep-Ebb Window\. Preserve evidence before the flood\./);
  assert.match(turn2.narrator, /Force hard priorities before the water returns\./);
  const act3Panel = (await viewsOf(game, "en", "panel")).find((item) => item.plugin === "official.plot")!;
  assert.deepEqual(act3Panel.block, {
    type: "card",
    title: "Main line (3/3)",
    rows: [
      { name: "Three-Stroke Warning", value: "done" },
      { name: "The Deep-Ebb Window", value: "done" },
      { name: "Expose the Truth", value: "current", share: 1 },
    ],
  });

  // Restart, download/restore preserve stage; undo and second route rewind cleanly.
  const reopened = await makeKernel().open("g");
  assert.match(JSON.stringify(await viewsOf(reopened, "en", "panel")), /Main line \(3\/3\)/);
  const saved = await kernel.save("g");
  const restored = await kernel.restore("g-stage-copy", saved);
  assert.match(JSON.stringify(await viewsOf(restored, "en", "panel")), /Expose the Truth/);

  assert.ok((await reopened.call("kernel@1/undo", null)).ok);
  assert.match(JSON.stringify(await viewsOf(reopened, "en", "panel")), /Main line \(2\/4\)/);
  assert.ok((await reopened.call("kernel@1/goto", { step: beforeAct2 })).ok);
  assert.match(JSON.stringify(await viewsOf(reopened, "en", "panel")), /Main line \(1\/4\)/);

  // Disabling official.plot keeps the game playable and hides the main-line card.
  assert.ok((await reopened.call("kernel@1/change", { off: ["official.plot"] })).ok);
  assert.deepEqual((await viewsOf(reopened, "en", "panel")).filter((item) => item.plugin === "official.plot"), []);

  // A world without stages stays completely quiet (no main-line card).
  const noStages = await setup(t, { "official.sheet": { values: [] }, "official.plot": { points: [{ id: "q", quest: "Q", goal: "G", when: "Done." }] } });
  const quietPanel = await noStages.viewsOf(noStages.game, "en", "panel");
  assert.equal(quietPanel.length, 1);
  assert.equal(quietPanel[0]!.block.type === "card" && quietPanel[0]!.block.title, "Q (0/1)");
});

test("pack check, CLI and web work end-to-end with main line, world rules, world values and manual adjustment, while mist-harbour stays unchanged", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "covel-b5-pack-"));
  t.after(() => rm(root, { recursive: true }));
  const packsDir = join(root, "packs");
  const worldDir = join(packsDir, "tidewatch");
  const gamesDb = join(root, "games.db");
  await mkdir(worldDir, { recursive: true });
  await writeFile(
    join(worldDir, "world.json"),
    JSON.stringify({
      title: { en: "Tidewatch", zh: "\u5b88\u6f6e\u6e2f" },
      summary: { en: "A harbor ruled by bells.", zh: "\u949f\u58f0\u652f\u914d\u7684\u6e2f\u53e3\u3002" },
      main: "official.narrator",
      plugins: ["official.narrator", "official.sheet", "official.plot"],
      settings: {
        "official.narrator": { world: { file: { en: "world.en.md", zh: "world.zh.md" } } },
        "official.sheet": {
          values: { file: { en: "values.en.json", zh: "values.zh.json" } },
          rules: { file: { en: "rules.en.json", zh: "rules.zh.json" } },
        },
        "official.plot": { points: { file: { en: "plot.en.json", zh: "plot.zh.json" } } },
      },
    }),
  );
  await writeFile(join(worldDir, "world.en.md"), "A quiet harbor waiting for the tide.");
  await writeFile(join(worldDir, "world.zh.md"), "\u7b49\u5f85\u9000\u6f6e\u7684\u9759\u6e2f\u3002");
  await writeFile(
    join(worldDir, "values.en.json"),
    JSON.stringify([
      { id: "hp", name: "Vitality", start: 10, min: 0, max: 10, health: true, rule: "Drops on harm." },
      { id: "tide", name: "Tide", stages: ["Warning", "Exposed"], start: 0, world: true, rule: "Moves with sea." },
      { id: "trust", name: "Guild Standing", start: 0, min: -2, max: 2, world: true, rule: "Rises on help." },
    ]),
  );
  await writeFile(
    join(worldDir, "values.zh.json"),
    JSON.stringify([
      { id: "hp", name: "\u4f53\u529b", start: 10, min: 0, max: 10, health: true, rule: "\u53d7\u4f24\u65f6\u4e0b\u964d\u3002" },
      { id: "tide", name: "\u6f6e\u6c50", stages: ["\u9884\u8b66", "\u9732\u5e95"], start: 0, world: true, rule: "\u968f\u6d77\u6f6e\u53d8\u5316\u3002" },
      { id: "trust", name: "\u516c\u4f1a\u58f0\u671b", start: 0, min: -2, max: 2, world: true, rule: "\u5e2e\u5fd9\u65f6\u4e0a\u5347\u3002" },
    ]),
  );
  await writeFile(
    join(worldDir, "rules.en.json"),
    JSON.stringify([{ id: "bell", name: "Bell Law", category: "Law", text: "Leave the steps on the flood bell." }]),
  );
  await writeFile(
    join(worldDir, "rules.zh.json"),
    JSON.stringify([{ id: "bell", name: "\u949f\u58f0\u5f8b", category: "\u6cd5\u4ee4", text: "\u8fd4\u6f6e\u949f\u54cd\u5fc5\u987b\u64a4\u79bb\u53f0\u9636\u3002" }]),
  );
  await writeFile(
    join(worldDir, "plot.en.json"),
    JSON.stringify([
      { id: "s1", stage: "Opening Watch", about: "Wait for the ebb." },
      { id: "s2", stage: "Exposed Ruins", about: "Search before the flood.", after: ["s1"], if: { tide: ["Exposed"] } },
    ]),
  );
  await writeFile(
    join(worldDir, "plot.zh.json"),
    JSON.stringify([
      { id: "s1", stage: "\u5f00\u5c40\u5b88\u671b", about: "\u7b49\u5f85\u9000\u6f6e\u3002" },
      { id: "s2", stage: "\u9057\u8ff9\u9732\u5e95", about: "\u8d81\u6da8\u6f6e\u524d\u641c\u67e5\u3002", after: ["s1"], if: { tide: ["\u9732\u5e95"] } },
    ]),
  );

  // Pack check passes in both languages.
  const packs = findPacks({ packs: packsDir });
  const checked = await checkPack(packs, worldDir, gamesDb);
  assert.deepEqual(checked.problems, []);
  assert.equal(checked.games.length, 2);

  // CLI: /form 1 adjusts Tide -> Exposed, advancing main line to stage 2/2; /undo rewinds back to 1/2.
  const cli = spawnSync(
    process.execPath,
    ["cli/play.ts", "--demo", "--new", "--world", "tidewatch", "--packs", packsDir, "--games", gamesDb, "--language", "en"],
    { input: "/form 1 value=Exposed\n/undo\n/quit\n", encoding: "utf8" },
  );
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /\[World rules\] \[Law\] Bell Law/);
  assert.match(cli.stdout, /\[World values\] Tide Warning/);
  assert.match(cli.stdout, /\[F1\] value\(Tide\)=Warning\{Warning\|Exposed\} -> Apply/);
  assert.match(cli.stdout, /Corrected Tide: Exposed/);
  assert.match(cli.stdout, /Main line: Exposed Ruins/);
  assert.match(cli.stdout, /\[Main line \(2\/2\)\]/);
  assert.match(cli.stdout, /\[Main line \(1\/2\)\]/);

  // Web server: POST /games + POST /games/:id/call sheet@1/set + SSE views work cleanly.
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
  const { id } = await post("/games", { world: "tidewatch", language: "zh-CN" });
  const setRes = await post(`/games/${id}/call`, { name: "sheet@1/set", input: { id: "tide", value: "\u9732\u5e95" }, request: "b5-set-1" });
  assert.equal(setRes.ok, true, JSON.stringify(setRes));
  const game = await kernel.open(id);
  const zhViews = (await game.views()).map((v) => ({ plugin: v.plugin, place: v.place, block: game.render(v, "zh-CN") }));
  assert.ok(zhViews.some((v) => v.plugin === "official.plot" && v.block.type === "card" && v.block.title === "\u4e3b\u7ebf\uff082/2\uff09"));
  assert.ok(zhViews.some((v) => v.plugin === "official.sheet" && v.place === "panel" && v.block.type === "card" && v.block.title === "\u4e16\u754c\u89c4\u5219"));
  assert.ok(zhViews.some((v) => v.plugin === "official.sheet" && v.place === "panel" && v.block.type === "card" && v.block.title === "\u4e16\u754c\u6570\u503c"));

  // Simple bundled world mist-harbour remains completely unchanged: no sheet panel tab and no main-line card.
  const harbour = await loadWorld(mistHarbourFolder, "en");
  const simple = await kernel.create({ id: "simple-harbour", ...harbour.start, first: undefined });
  await simple.resume();
  const simpleViews = (await simple.views()).map((v) => ({ plugin: v.plugin, place: v.place, block: simple.render(v, "en") }));
  assert.equal(simpleViews.some((v) => v.plugin === "official.sheet" && v.place === "panel"), false);
  assert.equal(simpleViews.some((v) => v.plugin === "official.plot" && v.block.type === "card" && v.block.title.startsWith("Main line")), false);
});


