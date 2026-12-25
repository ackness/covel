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
  options: { plugins?: string[]; language?: string } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), "covel-b6-"));
  t.after(() => rm(dir, { recursive: true }));
  const db = join(dir, "games.db");
  const asked: { purpose: string; last: string; system: string; tools: string[] }[] = [];
  let next: { story: string; calls: Call[] } = { story: "It begins.", calls: [] };
  const makeModel = () =>
    definePlugin({ id: "test.model", scope: "host" }).provide(model, {
      async text({ purpose, messages, tools }) {
        asked.push({
          purpose,
          system: messages[0]?.text ?? "",
          last: messages.at(-1)!.text,
          tools: (tools ?? []).map((tool) => tool.name),
        });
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
  const plugins = options.plugins ?? ["official.narrator", "official.bookkeeper", "official.sheet", "official.items", "official.plot"];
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
  { id: "trust", name: "Trust", start: 2, min: 0, max: 10, rule: "Rises on help." },
  { id: "tide", name: "Tide", stages: ["low", "rising", "flood"], start: 0, forward: true, rule: "Moves with sea." },
];

test("hidden events stay secret until unlocked, then expose hidden choices and grant rewards atomically", async (t) => {
  const points: Json = [
    {
      id: "secret-drawer",
      hidden: true,
      if: { trust: { min: 5 } },
      tell: "Su Yao glances at a locked drawer.",
      rewards: [{ item: "Unlogged Lantern", about: "Cold tide-stone lamp." }, { value: "tide", to: "rising" }],
      choices: [
        {
          id: "ask-register",
          label: "Press Su Yao privately about the duplicate register",
          tell: "Su Yao slides a salt-stained copybook across the desk.",
          rewards: [
            { item: "Register Notes", about: "Two copied dates.", count: 2 },
            { value: "trust", by: 2 },
          ],
        },
      ],
    },
    {
      id: "chained",
      hidden: true,
      if: { trust: { min: 7 } },
      tell: "Su Yao hands you the back-stair key.",
    },
  ];
  const { game, turn, viewsOf } = await setup(t, { "official.sheet": { values: sampleValues }, "official.plot": { points } });

  // Before unlock: completely invisible to player, narrator, and bookkeeper; plot@1/choose rejects unreached choice.
  assert.deepEqual(await viewsOf(game, "en", "ideas"), []);
  assert.deepEqual(await viewsOf(game, "en", "panel"), []);
  const opening = JSON.stringify(game.steps().flatMap((step) => step.changes).filter(({ plugin }) => plugin === "official.narrator"));
  assert.doesNotMatch(opening, /locked drawer|duplicate register|Unlogged Lantern|back-stair key/);
  const early = await game.call("plot@1/choose", { id: "ask-register" });
  assert.equal(early.ok, false);
  assert.equal(early.error.code, "not_found");

  // Model cannot see plot@1/choose as a tool.
  const first = await turn("I help Su Yao", "She nods.", { name: "sheet@1/change", input: { id: "trust", by: 3 } });
  assert.ok(!first.tools.includes("plot@1/choose"));

  // Once trust reaches 5: secret-drawer unlocks, grants item + stage reward, and exposes the hidden choice in ideas.
  const itemsPanel = (await viewsOf(game, "en", "panel")).find((v) => v.plugin === "official.items")!;
  assert.match(JSON.stringify(itemsPanel), /Unlogged Lantern/);
  assert.match(JSON.stringify(await viewsOf(game, "en", "status")), /"rising"/);
  assert.deepEqual(await viewsOf(game, "en", "ideas"), [
    {
      plugin: "official.plot",
      place: "ideas",
      block: {
        type: "choices",
        options: [{ label: "[Hidden] Press Su Yao privately about the duplicate register", call: "plot@1/choose", input: { id: "ask-register" } }],
      },
    },
  ]);
  assert.match(JSON.stringify(await viewsOf(game, "zh-CN", "ideas")), /\u3010\u9690\u85cf\u3011Press Su Yao/);
  assert.match(JSON.stringify(await viewsOf(game, "ja", "ideas")), /\u3010\u96a0\u3057\u3011Press Su Yao/);

  // Taking the hidden choice removes it from ideas, grants item + trust reward, chains downstream plot point, and tells narrator.
  assert.ok((await game.call("plot@1/choose", { id: "ask-register" })).ok);
  assert.deepEqual(await viewsOf(game, "en", "ideas"), []);
  assert.equal((await game.call("plot@1/choose", { id: "ask-register" })).ok, false, "each hidden choice can be taken only once");
  assert.match(JSON.stringify(await viewsOf(game, "en", "panel")), /Register Notes.*2/);
  assert.match(JSON.stringify(await viewsOf(game, "en", "status")), /"7\/10"/);

  const after = await turn("I examine the notes", "Cold ink gleams.");
  assert.match(after.narrator, /Su Yao glances at a locked drawer\./);
  assert.match(after.narrator, /Su Yao slides a salt-stained copybook across the desk\./);
  assert.match(after.narrator, /Su Yao hands you the back-stair key\./, "reward sheet change settled chained plot point");
});

test("unlockable rewards degrade cleanly when items or sheet plugins are off, and duplicate choice ids are rejected", async (t) => {
  const points: Json = [
    {
      id: "e1",
      hidden: true,
      if: { score: { min: 1 } },
      rewards: [{ item: "Coin" }, { value: "missing", by: 1 }],
      choices: [{ id: "dup", label: "One" }],
    },
    {
      id: "e2",
      hidden: true,
      when: "Later.",
      choices: [{ id: "dup", label: "Two" }],
    },
  ];
  await assert.rejects(
    setup(t, { "official.sheet": { values: [] }, "official.plot": { points } }),
    { code: "invalid_input", message: /two choices have the same id/ },
  );

  // Without official.items or official.sheet, plot still unlocks points and hidden choices cleanly.
  const withoutBag = await setup(
    t,
    {
      "official.plot": {
        points: [
          {
            id: "solo",
            hidden: true,
            when: "The bell rings.",
            rewards: [{ item: "Ghost Key" }, { value: "trust", by: 1 }],
            choices: [{ id: "c1", label: "Open the latch", rewards: [{ item: "Token" }] }],
          },
        ],
      },
    },
    { plugins: ["official.narrator", "official.bookkeeper", "official.plot"] },
  );
  await withoutBag.turn("I wait", "A bell tolls.", { name: "plot@1/happened", input: { id: "solo" } });
  assert.equal((await withoutBag.viewsOf(withoutBag.game, "en", "ideas")).length, 1);
  assert.ok((await withoutBag.game.call("plot@1/choose", { id: "c1" })).ok);
  assert.deepEqual(await withoutBag.viewsOf(withoutBag.game, "en", "ideas"), []);
});

test("hidden choices and rewards survive undo, restart, second route, download and restore", async (t) => {
  const points: Json = [
    {
      id: "cache",
      hidden: true,
      if: { trust: { min: 4 } },
      choices: [
        { id: "take-gold", label: "Take the hidden pouch", rewards: [{ item: "Gold Pouch" }] },
        { id: "leave-gold", label: "Leave it untouched", rewards: [{ value: "trust", by: 2 }] },
      ],
    },
  ];
  const { game, kernel, makeKernel, viewsOf } = await setup(t, { "official.sheet": { values: sampleValues }, "official.plot": { points } });
  assert.ok((await game.call("sheet@1/set", { id: "trust", value: 4 })).ok);
  const unlockedSeq = game.steps().at(-1)!.seq;

  assert.ok((await game.call("plot@1/choose", { id: "take-gold" })).ok);
  assert.match(JSON.stringify(await viewsOf(game, "en", "panel")), /Gold Pouch/);

  // Restart keeps the chosen state and item reward.
  const reopened = await makeKernel().open("g");
  assert.match(JSON.stringify(await viewsOf(reopened, "en", "panel")), /Gold Pouch/);
  assert.equal((await reopened.call("plot@1/choose", { id: "take-gold" })).ok, false);

  // Undo reverts both the choice and the granted item, restoring the hidden choice in ideas.
  assert.ok((await reopened.call("kernel@1/undo", null)).ok);
  assert.doesNotMatch(JSON.stringify(await viewsOf(reopened, "en", "panel")), /Gold Pouch/);
  assert.match(JSON.stringify(await viewsOf(reopened, "en", "ideas")), /Take the hidden pouch/);

  // Second route takes the alternative hidden choice; download/restore preserves it.
  assert.ok((await reopened.call("kernel@1/goto", { step: unlockedSeq })).ok);
  assert.ok((await reopened.call("plot@1/choose", { id: "leave-gold" })).ok);
  assert.match(JSON.stringify(await viewsOf(reopened, "en", "status")), /"6\/10"/);

  const saved = await kernel.save("g");
  const restored = await kernel.restore("g-copy", saved);
  assert.match(JSON.stringify(await viewsOf(restored, "en", "status")), /"6\/10"/);
  assert.doesNotMatch(JSON.stringify(await viewsOf(restored, "en", "ideas")), /Leave it untouched/);
});
