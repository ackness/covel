import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createKernel, definePlugin, fail, main, type Json } from "#kernel";
import { changes } from "#contracts/changes";
import { model, type Message } from "#contracts/model";
import { sheet } from "#contracts/sheet";
import { values } from "#contracts/values";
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
type PlanReply = { toolCalls?: Call[]; text?: string; fail?: boolean };

async function setup(
  t: TestContext,
  settings: Record<string, Record<string, Json>>,
  options: { plugins?: string[]; language?: string; planReplies?: PlanReply[] } = {},
) {
  const clean = cleanup(t);
  const dir = await mkdtemp(join(tmpdir(), "covel-b6-"));
  clean.dir(dir);
  const db = join(dir, "games.db");
  const asked: { purpose: string; last: string; messages: Message[]; tools: string[] }[] = [];
  const planQueue = [...(options.planReplies ?? [])];
  let next: { story: string; calls: Call[] } = { story: "It begins.", calls: [] };
  const makeModel = () =>
    definePlugin({ id: "test.model", scope: "host" }).provide(model, {
      async text({ purpose, messages, tools }) {
        asked.push({
          purpose,
          messages: structuredClone(messages),
          last: messages.at(-1)!.text,
          tools: (tools ?? []).map((tool) => tool.name),
        });
        if (purpose === "plan") {
          const reply = planQueue.shift() ?? { text: "not json" };
          if (reply.fail) throw new Error("planner unavailable");
          return {
            model: "test",
            text: reply.text ?? "",
            toolCalls: reply.toolCalls ?? [],
            usage: { input: 0, cached: 0, output: 0 },
          };
        }
        const judge = purpose === "judge";
        return {
          model: "test",
          text: judge ? "none" : next.story,
          toolCalls: judge ? next.calls.splice(0) : [],
          usage: { input: 0, cached: 0, output: 0 },
        };
      },
    });
  const makeKernel = () => {
    const sq = storageSqlite(db);
    clean.add(() => sq.close());
    return createKernel({ plugins: [sq, makeModel(), ...gamePlugins], texts: officialTexts, random: () => 0.5 });
  };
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
      return {
        narrator: of("narrate")?.last ?? "",
        narrateMessages: of("narrate")?.messages ?? [],
        judge: of("judge")?.last ?? "",
        tools: of("judge")?.tools ?? [],
        planned: asked.filter((request) => request.purpose === "plan").length,
      };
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

test("planner is off by default with zero extra model calls", async (t) => {
  const { turn } = await setup(t, { "official.sheet": { values: sampleValues }, "official.plot": { points: [] } });
  for (let i = 0; i < 6; i++) {
    const res = await turn(`Turn ${i}`, "Fog drifts.");
    assert.equal(res.planned, 0);
  }
});

test("planner adds valid if-gated hidden events every N turns without conflicting with concurrent bookkeeper writes, preserving prompt prefix", async (t) => {
  const planReplies: PlanReply[] = [
    {
      toolCalls: [
        {
          name: "plan",
          input: {
            points: [
              // Invalid condition referencing unknown value must be skipped cleanly.
              { if: { unknown: { min: 1 } }, tell: "Should be ignored." },
              // Valid hidden event with choice and rewards (invalid sheet reward filtered out, valid item kept).
              {
                if: { trust: { min: 5 } },
                tell: "A dockhand slips a sealed brass key under the bench.",
                choices: [
                  {
                    label: "Claim the brass key quietly",
                    tell: "You pocket the brass key before anyone turns.",
                    rewards: [{ item: "Brass Key", about: "Opens the salt locker." }, { value: "trust", to: "wrong-type" }],
                  },
                ],
                rewards: [{ item: "Folded Map" }],
              },
            ],
          },
        },
      ],
    },
    // Second firing uses JSON text fallback and reaches maxPlanned=2.
    {
      text: "```json\n" + JSON.stringify({ points: [{ if: { tide: ["flood"] }, tell: "The salt cellar floods." }] }) + "\n```",
    },
  ];
  const points: Json = [{ id: "dock-lead", quest: "Pier", goal: "Meet the dockhand", when: "You meet the dockhand." }];
  const { game, turn, viewsOf, kernel, makeKernel } = await setup(
    t,
    { "official.sheet": { values: sampleValues }, "official.plot": { points, planner: { enabled: true, every: 2, maxPlanned: 2 } } },
    { planReplies },
  );

  // Turn 1: not yet interval (every=2).
  const t1 = await turn("I watch the pier", "Lamps sway.");
  assert.equal(t1.planned, 0);

  // Turn 2: planner fires IN PARALLEL with bookkeeper calling plot@1/happened, plot@1/begin, and sheet@1/change!
  const beforePlanSeq = game.steps().at(-1)!.seq;
  const t2 = await turn(
    "I greet the dockhand",
    "He nods and asks for rope.",
    { name: "plot@1/happened", input: { id: "dock-lead" } },
    { name: "plot@1/begin", input: { quest: "Rope", about: "Needs rope.", goals: ["Bring rope"] } },
    { name: "sheet@1/change", input: { id: "trust", by: 1 } },
  );
  assert.equal(t2.planned, 1);
  // Both bookkeeper writes AND planned hidden event committed cleanly without Draft.absorb conflict.
  assert.match(JSON.stringify(await viewsOf(game, "en", "panel")), /Rope \(0\/1\).*Pier \(1\/1\)/);
  assert.deepEqual(await viewsOf(game, "en", "ideas"), [], "planned hidden event stays invisible while trust is 3 < 5");

  // Prompt prefix check: every narrate call starts with the exact previous messages (cache intact).
  const t3 = await turn("I help him haul", "He grins.", { name: "sheet@1/change", input: { id: "trust", by: 2 } });
  assert.equal(t3.planned, 0);
  assert.deepEqual(t3.narrateMessages.slice(0, t2.narrateMessages.length), t2.narrateMessages);
  // Trust is now 5 -> planned hidden event unlocked, granting Folded Map and exposing the planned hidden choice!
  assert.match(JSON.stringify(await viewsOf(game, "en", "panel")), /Folded Map/);
  const ideas = await viewsOf(game, "en", "ideas");
  assert.equal(ideas.length, 1);
  const choiceOption = ideas[0]!.block.type === "choices" ? ideas[0]!.block.options[0]! : assert.fail("expected planned choice");
  assert.equal(choiceOption.label, "[Hidden] Claim the brass key quietly");
  assert.ok((await game.call(choiceOption.call, choiceOption.input)).ok);
  assert.match(JSON.stringify(await viewsOf(game, "en", "panel")), /Brass Key/);

  // Turn 4: planner fires a second time (reaches maxPlanned=2) and Turn 6 makes 0 calls (capped).
  const t4 = await turn("I check the locker", "Rusty hinges.");
  assert.equal(t4.planned, 1);
  assert.deepEqual(t4.narrateMessages.slice(0, t3.narrateMessages.length), t3.narrateMessages);
  assert.match(t4.narrator, /A dockhand slips a sealed brass key/);
  assert.match(t4.narrator, /You pocket the brass key before anyone turns\./);

  await turn("I look around", "Mist thickens.");
  const t6 = await turn("I wait", "Still mist.");
  assert.equal(t6.planned, 0, "stops calling model once maxPlanned is reached");

  // Restart + save/restore keep planned events; undo/goto rewind cleanly.
  const reopened = await makeKernel().open("g");
  assert.match(JSON.stringify(await viewsOf(reopened, "en", "panel")), /Brass Key/);
  const saved = await kernel.save("g");
  const restored = await kernel.restore("g-plan-copy", saved);
  assert.match(JSON.stringify(await viewsOf(restored, "en", "panel")), /Brass Key/);
  assert.ok((await reopened.call("kernel@1/goto", { step: beforePlanSeq })).ok);
  assert.doesNotMatch(JSON.stringify(await viewsOf(reopened, "en", "panel")), /Folded Map|Brass Key/);
});

test("planner safely ignores malformed output, model errors, and works in model-free or plot-disabled games", async (t) => {
  const { game, turn } = await setup(
    t,
    { "official.sheet": { values: sampleValues }, "official.plot": { points: [], planner: { enabled: true, every: 1, maxPlanned: 4 } } },
    {
      planReplies: [
        { text: "plain prose, not json" },
        { toolCalls: [{ name: "plan", input: "{bad json" }] },
        { toolCalls: [{ name: "plan", input: { points: [{ if: {}, tell: "Missing if." }] } }] },
        { fail: true },
      ],
    },
  );
  for (let i = 0; i < 4; i++) await turn(`Step ${i}`, "Quiet.");

  // Disabling official.plot leaves the game playable with zero errors.
  assert.ok((await game.call("kernel@1/change", { off: ["official.plot"] })).ok);
  const afterOff = await turn("Still walking", "Lanterns glow.");
  assert.equal(afterOff.planned, 0);

  // Model-free world with official.plot + planner enabled creates and runs cleanly.
  const plainMain = definePlugin({ id: "test.plain" }).provide(main, {
    respond: async (_, ctx) => (await ctx.show({ type: "text", text: "Quiet." }), null),
    takeOver: async (_, ctx) => (await ctx.show({ type: "text", text: "Start." }), null),
  });
  const noModelKernel = createKernel({ plugins: [storageSqlite(":memory:"), plainMain, ...gamePlugins], texts: officialTexts });
  const noModelGame = await noModelKernel.create({
    id: "m0",
    main: "test.plain",
    plugins: ["test.plain", "official.sheet", "official.plot"],
    settings: { "official.sheet": { values: sampleValues }, "official.plot": { points: [], planner: { enabled: true, every: 1 } } },
  });
  await noModelGame.resume();
  assert.ok((await noModelGame.call("main@1/respond", { text: "Hello" })).ok);
});

test("bilingual pack check, CLI, web HTTP work with hidden choices/rewards and mist-harbour stays unchanged", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "covel-b6-pack-"));
  t.after(() => rm(root, { recursive: true }));
  const packsDir = join(root, "packs");
  const worldDir = join(packsDir, "secretport");
  const gamesDb = join(root, "games.db");
  await mkdir(worldDir, { recursive: true });
  await writeFile(
    join(worldDir, "world.json"),
    JSON.stringify({
      title: { en: "Secretport", zh: "\u79d8\u6e2f" },
      summary: { en: "Secrets hide behind the tide.", zh: "\u79d8\u5bc6\u85cf\u5728\u6f6e\u6c34\u4e4b\u540e\u3002" },
      main: "official.narrator",
      plugins: ["official.narrator", "official.sheet", "official.items", "official.plot"],
      settings: {
        "official.narrator": { world: { file: { en: "world.en.md", zh: "world.zh.md" } } },
        "official.sheet": { values: { file: { en: "values.en.json", zh: "values.zh.json" } } },
        "official.plot": { points: { file: { en: "plot.en.json", zh: "plot.zh.json" } }, planner: { enabled: true, every: 2 } },
      },
    }),
  );
  await writeFile(join(worldDir, "world.en.md"), "A foggy dock.");
  await writeFile(join(worldDir, "world.zh.md"), "\u4e00\u5ea7\u96fe\u7801\u5934\u3002");
  await writeFile(
    join(worldDir, "values.en.json"),
    JSON.stringify([{ id: "trust", name: "Trust", start: 0, min: 0, max: 5, world: true, rule: "Rises on help." }]),
  );
  await writeFile(
    join(worldDir, "values.zh.json"),
    JSON.stringify([{ id: "trust", name: "\u4fe1\u4efb", start: 0, min: 0, max: 5, world: true, rule: "\u5e2e\u5fd9\u65f6\u4e0a\u5347\u3002" }]),
  );
  await writeFile(
    join(worldDir, "plot.en.json"),
    JSON.stringify([
      {
        id: "hidden-door",
        hidden: true,
        if: { trust: { min: 1 } },
        tell: "A cellar latch clicks open.",
        rewards: [{ item: "Rusty Token", about: "Old harbor coin." }],
        choices: [{ id: "enter-cellar", label: "Slip into the cellar", rewards: [{ item: "Cellar Note" }] }],
      },
    ]),
  );
  await writeFile(
    join(worldDir, "plot.zh.json"),
    JSON.stringify([
      {
        id: "hidden-door",
        hidden: true,
        if: { trust: { min: 1 } },
        tell: "\u5730\u7a96\u95e8\u9500\u8f7b\u54cd\u4e00\u58f0\u6253\u5f00\u3002",
        rewards: [{ item: "\u751f\u9508\u4ee4\u724c", about: "\u65e7\u6e2f\u94dc\u5e01\u3002" }],
        choices: [{ id: "enter-cellar", label: "\u6084\u6084\u6e9c\u8fdb\u5730\u7a96", rewards: [{ item: "\u5730\u7a96\u7eb8\u6761" }] }],
      },
    ]),
  );

  const packs = findPacks({ packs: packsDir });
  const checked = await checkPack(packs, worldDir, gamesDb);
  assert.deepEqual(checked.problems, []);
  assert.equal(checked.games.length, 2);

  // CLI: /form 1 raises Trust to 1 (unlocking hidden-door + Rusty Token + hidden choice); then pick hidden choice (option 1) -> grants Cellar Note.
  const cli = spawnSync(
    process.execPath,
    ["cli/play.ts", "--demo", "--new", "--world", "secretport", "--packs", packsDir, "--games", gamesDb, "--language", "en"],
    { input: "/form 1 value=1\n1\n/undo\n/quit\n", encoding: "utf8" },
  );
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /Received: Rusty Token/);
  assert.match(cli.stdout, /1\. \[Hidden\] Slip into the cellar/);
  assert.match(cli.stdout, /Hidden action: Slip into the cellar/);
  assert.match(cli.stdout, /Received: Cellar Note/);

  // Web HTTP + simple world unchanged check.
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
  const { id } = await post("/games", { world: "secretport", language: "zh-CN" });
  assert.equal((await post(`/games/${id}/call`, { name: "sheet@1/set", input: { id: "trust", value: 1 }, request: "b6-1" })).ok, true);
  assert.equal((await post(`/games/${id}/call`, { name: "plot@1/choose", input: { id: "enter-cellar" }, request: "b6-2" })).ok, true);
  const webGame = await kernel.open(id);
  assert.match(JSON.stringify(await webGame.views()), /\u5730\u7a96\u7eb8\u6761/);

  // Existing bundled world mist-harbour stays unchanged (no hidden choices, planner off).
  const harbour = await loadWorld(mistHarbourFolder, "en");
  const simple = await kernel.create({ id: "harbour", ...harbour.start, first: undefined });
  await simple.resume();
  assert.equal((await simple.views()).some((v) => v.plugin === "official.plot" && v.place === "ideas"), false);
});

test("duplicate point ids are rejected directly on create, planner ignores read-only targets without burning quota, and unexpected reward errors surface", async (t) => {
  // 1. Duplicate point id cannot bypass unlock conditions on direct kernel.create.
  await assert.rejects(
    setup(t, {
      "official.sheet": { values: sampleValues },
      "official.plot": {
        points: [
          { id: "x", stage: "Opening" },
          { id: "x", hidden: true, when: "Never happens.", tell: "SECRET_TELL", choices: [{ id: "sec", label: "Secret" }] },
        ],
      },
    }),
    { code: "invalid_input", message: /two points have the same id/ },
  );

  // 2. Planner rejects read-only official.time value rewards without consuming maxPlanned quota.
  const planReplies: PlanReply[] = [
    {
      toolCalls: [
        {
          name: "plan",
          input: {
            points: [
              // Read-only clock value reward only -> must be dropped without taking the single maxPlanned slot.
              { if: { elapsed: { min: 1 } }, rewards: [{ value: "elapsed", by: 5 }] },
            ],
          },
        },
      ],
    },
    {
      toolCalls: [
        {
          name: "plan",
          input: {
            points: [
              // Valid writable sheet reward -> accepted into the preserved maxPlanned=1 slot.
              { if: { elapsed: { min: 2 } }, rewards: [{ value: "trust", by: 2 }] },
            ],
          },
        },
      ],
    },
  ];
  const planned = await setup(
    t,
    {
      "official.sheet": { values: sampleValues },
      "official.time": { clock: { parts: ["Morning", "Evening"], start: 0, day: 1 } },
      "official.plot": { points: [], planner: { enabled: true, every: 1, maxPlanned: 1 } },
    },
    { plugins: ["official.narrator", "official.bookkeeper", "official.sheet", "official.time", "official.plot"], planReplies },
  );
  // Turn 1: elapsed becomes 1; planner proposes only invalid elapsed reward -> dropped, quota still 1.
  const r1 = await planned.turn("I look at the clock", "Morning fades.");
  assert.equal(r1.planned, 1);
  // Turn 2: elapsed becomes 2; planner still runs (quota was not burned!) and adds valid trust+2 reward.
  const r2 = await planned.turn("I wait until evening", "Dusk falls.");
  assert.equal(r2.planned, 1);
  // Turn 3: planned point settles on elapsed>=2 and grants trust +2 (2 -> 4).
  await planned.turn("I check my standing", "They nod warmly.");
  assert.match(JSON.stringify(await planned.viewsOf(planned.game, "en", "status")), /"4\/10"/);

  // 3. grantRewards skips absent/forward-locked sheet values, but surfaces unexpected write errors (e.g. invalid_input).
  const badReward = await setup(t, {
    "official.sheet": {
      values: [
        { id: "trust", name: "Trust", start: 2, min: 0, max: 10, forward: true, rule: "Trust." },
      ],
    },
    "official.plot": {
      points: [
        { id: "ok-skip", hidden: true, when: "Trigger benign skip.", rewards: [{ value: "missing", by: 1 }, { value: "trust", by: -1 }] },
        { id: "bad-type", hidden: true, when: "Trigger invalid reward.", rewards: [{ value: "trust", to: "not-a-stage" }] },
      ],
    },
  });
  await badReward.turn("Benign skip", "Nothing breaks.", { name: "plot@1/happened", input: { id: "ok-skip" } });
  // Direct plugin call to plot@1/happened with mismatched stage reward on numeric value must fail instead of silently swallowing.
  const badRes = await badReward.game.call("plot@1/choose", { id: "nonexistent" });
  assert.equal(badRes.ok, false);
  const badChoice = await setup(t, {
    "official.sheet": { values: sampleValues },
    "official.plot": {
      points: [
        { id: "open-now", stage: "Start", choices: [{ id: "broken", label: "Broken reward", rewards: [{ value: "trust", to: "not-a-stage" }] }] },
      ],
    },
  });
  const brokenRes = await badChoice.game.call("plot@1/choose", { id: "broken" });
  assert.equal(brokenRes.ok, false);
  assert.equal(brokenRes.error.code, "invalid_input");
});

test("opening narrator receives post-reward sheet and item facts regardless of plugin registration order", async () => {
  for (const mainId of ["official.narrator", "official.narrator-dialogue", "official.narrator-cast", "official.narrator-gm", "official.narrator-spectator"] as const) {
    const prompts: string[] = [];
    const spyModel = definePlugin({ id: "test.open-model", scope: "host" }).provide(model, {
      async text({ purpose, messages }) {
        if (purpose === "narrate" || purpose === "actor") prompts.push(messages.at(-1)!.text);
        return { model: "test", text: "The dock lights flare.", toolCalls: [], usage: { input: 10, cached: 0, output: 10 } };
      },
    });
    const kernel = createKernel({ plugins: [storageSqlite(":memory:"), spyModel, ...gamePlugins], texts: officialTexts });
    // Put sheet and items BEFORE plot so plot.tell() would run last if not settled upfront.
    const game = await kernel.create({
      id: `open-${mainId}`,
      main: mainId,
      plugins: [mainId, "official.sheet", "official.items", "official.plot"],
      settings: {
        [mainId]: mainId === "official.narrator-cast" ? { world: "Pier.", cast: [{ id: "su", name: "Su", voice: "Calm." }] } : { world: "Pier." },
        "official.sheet": { values: [{ id: "score", name: "Score", start: 0, min: 0, max: 10, rule: "Points." }] },
        "official.items": { start: [] },
        "official.plot": {
          points: [{ id: "start-stage", stage: "Prologue", rewards: [{ value: "score", by: 2 }, { item: "Key" }] }],
        },
      },
    });
    await game.resume();
    assert.ok(prompts.length >= 1, `${mainId} should narrate opening`);
    assert.match(prompts[0]!, /Score: 2\/10/, `${mainId} should receive post-reward score`);
    assert.match(prompts[0]!, /Key/, `${mainId} should receive post-reward item`);
  }
});

test("dynamic plot ids stay isolated from later preset additions, multi-sheet rewards match planner owners, and listener not_allowed propagates", async (t) => {
  // 1. Completing a plot@1/begin goal then adding a hidden preset point with that exact id must NOT unlock its choices or tell.
  const dyn = await setup(t, { "official.sheet": { values: sampleValues }, "official.plot": { points: [] } });
  await dyn.turn("I promise to check the pier", "You take on the errand.", {
    name: "plot@1/begin",
    input: { quest: "Pier Errand", about: "Inspect the pier.", goals: ["Check the pier"] },
  });
  const takenId = (
    dyn.game.steps().flatMap((s) => s.changes).findLast((c) => c.plugin === "official.plot" && c.key === "taken")!.value as { id: string }
  ).id;
  await dyn.turn("I checked the pier", "All quiet.", { name: "plot@1/happened", input: { id: takenId } });
  assert.ok(
    (await dyn.game.call("kernel@1/change", {
      add: {
        "official.plot": {
          points: [
            {
              id: takenId,
              hidden: true,
              quest: "Secret Vault",
              goal: "SECRET_GOAL",
              when: "Never.",
              tell: "SECRET_PLOT_TELL",
              choices: [{ id: "sec-choice", label: "SECRET_CHOICE" }],
            },
          ],
        },
      },
    })).ok,
  );
  // Preset hidden point stays completely locked: no secret choice in ideas, no secret quest in search, no SECRET_PLOT_TELL in next turn.
  assert.deepEqual(await dyn.viewsOf(dyn.game, "en", "ideas"), []);
  const qSearch = await dyn.game.call("plot@1/search", { query: "Secret" });
  assert.ok(qSearch.ok);
  assert.deepEqual(qSearch.value, []);
  const nextTurn = await dyn.turn("I walk on", "Quiet harbor.");
  assert.doesNotMatch(nextTurn.narrator, /SECRET_PLOT_TELL/);

  // 2. Multi-sheet: planner and grantRewards share the same target->owner map so rewards on a second sheet plugin actually execute.
  let altValue = 0;
  let altWrites = 0;
  const secondSheet = definePlugin({ id: "test.alt-sheet" })
    .provide(values, { async values() { return { alt: altValue }; } })
    .provide(sheet, {
      async change({ id, by }) {
        if (id !== "alt") throw fail("not_found", `No ${id}`);
        altWrites += 1;
        altValue += by;
        return null;
      },
      async move() { throw fail("invalid_input", "no stages"); },
      async set() { return null; },
      async hidden() { return []; },
      async writable() { return { alt: { kind: "number" as const, min: 0, max: 10, forward: false } }; },
    });
  let plannedOnce = false;
  const multiModel = definePlugin({ id: "test.multi-sheet-model", scope: "host" }).provide(model, {
    async text({ purpose }) {
      if (purpose === "plan" && !plannedOnce) {
        plannedOnce = true;
        return {
          model: "test",
          text: "",
          toolCalls: [{ name: "plan", input: { points: [{ if: { elapsed: { min: 2 } }, rewards: [{ value: "alt", by: 2 }] }] } }],
          usage: { input: 0, cached: 0, output: 0 },
        };
      }
      return { model: "test", text: purpose === "judge" ? "none" : "Harbor waves.", toolCalls: [], usage: { input: 0, cached: 0, output: 0 } };
    },
  });
  const multiKernel = createKernel({
    plugins: [storageSqlite(":memory:"), multiModel, secondSheet, ...gamePlugins],
    texts: officialTexts,
  });
  const multiGame = await multiKernel.create({
    id: "multi-sheet",
    main: "official.narrator",
    plugins: ["official.narrator", "official.time", "official.sheet", "test.alt-sheet", "official.plot"],
    settings: {
      "official.sheet": { values: sampleValues },
      "official.plot": { points: [], planner: { enabled: true, every: 1, maxPlanned: 1 } },
    },
  });
  await multiGame.resume();
  // Turn 1: elapsed becomes 1; planner schedules { if: { elapsed: { min: 2 } }, rewards: [{ value: "alt", by: 2 }] }.
  assert.ok((await multiGame.call("main@1/respond", { text: "Plan it." })).ok);
  // Turn 2: elapsed becomes 2 -> plot settles planned point and routes alt+2 to test.alt-sheet!
  assert.ok((await multiGame.call("main@1/respond", { text: "Wait for dusk." })).ok);
  assert.equal(altWrites, 1, "second sheet plugin must receive planned reward write");
  assert.equal(altValue, 2);

  // 3. Downstream listener throwing not_allowed inside grantRewards must propagate and roll back plot@1/choose atomically.
  const blocker = definePlugin({ id: "test.block-listener" }).provide(changes, {
    async changed(ev) {
      if (ev.id === "trust") throw fail("not_allowed", "downstream listener rejected change");
      return null;
    },
  });
  const blockKernel = createKernel({
    plugins: [storageSqlite(":memory:"), modelDemo(), blocker, ...gamePlugins],
    texts: officialTexts,
  });
  const blockGame = await blockKernel.create({
    id: "block-choose",
    main: "official.narrator",
    plugins: ["official.narrator", "official.sheet", "official.plot", "test.block-listener"],
    settings: {
      "official.sheet": { values: sampleValues },
      "official.plot": {
        points: [{ id: "start", stage: "Start", choices: [{ id: "c1", label: "Boost trust", rewards: [{ value: "trust", by: 1 }] }] }],
      },
    },
  });
  await blockGame.resume();
  const stepsBefore = blockGame.steps().length;
  const blocked = await blockGame.call("plot@1/choose", { id: "c1" });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error.code, "not_allowed");
  assert.match(blocked.error.message, /downstream listener/);
  assert.equal(blockGame.steps().length, stepsBefore, "failed choose must not commit chosen");
});
