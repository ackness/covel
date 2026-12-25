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
