import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createKernel, definePlugin, type Json } from "#kernel";
import { model } from "#contracts/model";
import { checkPack } from "../cli/check.ts";
import { findPacks, worldsFolder } from "../cli/packs.ts";
import { mistHarbourFolder } from "./fixtures.ts";
import { loadPlugins } from "../cli/plugins.ts";
import { loadWorld, restore, save } from "../cli/program.ts";
import { modelDemo } from "../plugins/model-demo/index.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";
import { drawRelationsGraph } from "../web/page/relations-graph.ts";

const { plugins: gamePlugins, texts: officialTexts } = await loadPlugins();

type Call = { name: string; input: Json };
type Graph = {
  nodes: { id: string; name: string; kind: "person" | "faction"; about?: string }[];
  edges: { from: string; to: string; label: string; attitude: string; mutual: boolean; note?: string }[];
};

async function setup(
  settings: Record<string, Record<string, Json>> = {},
  {
    language = "en",
    plugins = ["official.narrator", "official.bookkeeper", "official.relations"],
    games = ":memory:",
  }: { language?: string; plugins?: string[]; games?: string } = {},
) {
  const asked: { purpose: string; messages: { role: string; text: string }[]; tools: { name: string; description: string }[] }[] = [];
  let next: { story: string; calls: Call[] } = { story: "Fog drifts across the docks.", calls: [] };
  const scripted = definePlugin({ id: "test.model", scope: "host" }).provide(model, {
    async text({ purpose, messages, tools }) {
      asked.push({ purpose, messages: structuredClone(messages), tools: structuredClone(tools) });
      const toolCalls = purpose === "judge" ? next.calls.splice(0) : [];
      return { model: "test", text: purpose === "judge" ? "none" : next.story, toolCalls, usage: { input: 0, cached: 0, output: 0 } };
    },
  });
  const makeKernel = () => createKernel({ plugins: [storageSqlite(games), scripted, ...gamePlugins], texts: officialTexts });
  const kernel = makeKernel();
  const game = await kernel.create({
    id: "g",
    main: "official.narrator",
    language,
    plugins,
    origin: { world: "mistport", extensions: [] },
    settings,
  });
  await game.resume();
  return {
    kernel,
    makeKernel,
    game,
    asked,
    async list(target = game) {
      const res = await target.call("relations@1/list", null);
      assert.ok(res.ok, JSON.stringify(res));
      return res.value as Graph;
    },
    async turn(text: string, story = "The factions maneuver.", ...calls: Call[]) {
      next = { story, calls };
      asked.length = 0;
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

test("people and faction relations render as localized lists, keep hidden entries secret, and keep prompt prefix stable", async () => {
  const relSettings: Json = {
    entities: [
      { id: "su-yao", name: "Su Yao", kind: "person", aliases: ["Archivist"], about: "Guild archivist." },
      { id: "guild", name: "Tide Guild", kind: "faction", about: "Appraisers of the port." },
      { id: "salt", name: "Salt Fangs", kind: "faction", about: "Dock smugglers." },
      { id: "cult", name: "Sunken Bell", kind: "faction", hidden: true, about: "Secret sect." },
    ],
    relations: [
      { from: "su-yao", to: "guild", label: "Archivist", attitude: "ally", mutual: false, note: "Keeps the ledgers." },
      { from: "guild", to: "salt", label: "Rivals", attitude: "hostile", mutual: true },
      { from: "salt", to: "cult", label: "Secret pact", attitude: "ally", mutual: true, hidden: true },
    ],
  };
  const { asked, list, turn, panel } = await setup({ "official.relations": relSettings });

  // Hidden entity & hidden relation never leak to player list, panel, or narrator opening.
  const initial = await list();
  assert.deepEqual(initial.nodes.map((n) => `${n.id}:${n.kind}`), ["su-yao:person", "guild:faction", "salt:faction"]);
  assert.equal(initial.edges.length, 2);
  const openingNarrate = asked.find((r) => r.purpose === "narrate")!.messages;
  assert.doesNotMatch(openingNarrate[0]!.text, /Tide Guild/, "relations stay out of system prompt");
  assert.match(openingNarrate.at(-1)!.text, /Su Yao \u2192 Tide Guild: Archivist \(Ally\) \u2014 Keeps the ledgers\./);
  assert.doesNotMatch(openingNarrate.at(-1)!.text, /Sunken Bell|Secret pact/);

  // Localized panel rendering across en, zh-CN, and ja.
  assert.deepEqual(await panel("en"), [
    {
      type: "card",
      title: "Relations",
      rows: [
        { name: "Su Yao \u2192 Tide Guild", value: "Archivist (Ally) \u2014 Keeps the ledgers." },
        { name: "Tide Guild \u2194 Salt Fangs", value: "Rivals (Hostile)" },
      ],
    },
  ]);
  assert.deepEqual(await panel("zh-CN"), [
    {
      type: "card",
      title: "\u5173\u7cfb",
      rows: [
        { name: "Su Yao \u2192 Tide Guild", value: "Archivist\uff08\u540c\u76df\uff09\u2014\u2014 Keeps the ledgers." },
        { name: "Tide Guild \u2194 Salt Fangs", value: "Rivals\uff08\u654c\u5bf9\uff09" },
      ],
    },
  ]);
  assert.deepEqual(await panel("ja"), [
    {
      type: "card",
      title: "\u95a2\u4fc2",
      rows: [
        { name: "Su Yao \u2192 Tide Guild", value: "Archivist\uff08\u540c\u76df\uff09\u2014 Keeps the ledgers." },
        { name: "Tide Guild \u2194 Salt Fangs", value: "Rivals\uff08\u6575\u5bfe\uff09" },
      ],
    },
  ]);

  // Bookkeeper sets a new relation matching by alias, introduces a new person, reveals hidden cult, and supersedes rivals.
  const t1 = await turn(
    "We broker a truce and spot Iron Meg",
    "Archivist meets Iron Meg; Guild and Salt Fangs call a truce; Sunken Bell steps out.",
    { name: "relations@1/set", input: { from: "Archivist", to: "Iron Meg", label: "Informant", attitude: "friendly", mutual: true, toKind: "person" } },
    { name: "relations@1/set", input: { from: "guild", to: "salt", label: "Uneasy truce", attitude: "tense", mutual: true } },
    { name: "relations@1/set", input: { from: "salt", to: "Sunken Bell", label: "Smuggling pact", attitude: "ally", mutual: true } },
  );
  assert.deepEqual(t1.narrator.slice(0, openingNarrate.length), openingNarrate, "prompt prefix stays stable");
  assert.equal(t1.narrator.at(-1)!.text, "[player] We broker a truce and spot Iron Meg", "unchanged relations are not repeated");
  assert.match(t1.judge.at(-1)!.text, /- su-yao: Su Yao \(person\)/);
  assert.deepEqual(t1.messages, [
    "Relation \u00b7 Su Yao & Iron Meg: Informant",
    "Relation \u00b7 Tide Guild & Salt Fangs: Uneasy truce",
    "Relation \u00b7 Salt Fangs & Sunken Bell: Smuggling pact",
  ]);

  const afterSet = await list();
  assert.ok(afterSet.nodes.some((n) => n.name === "Iron Meg" && n.kind === "person"));
  assert.ok(afterSet.nodes.some((n) => n.id === "cult" && n.kind === "faction"), "hidden entity revealed when relation is set");
  assert.equal(afterSet.edges.filter((e) => e.from === "guild" && e.to === "salt").length, 1, "superseded without duplicate");
  assert.equal(afterSet.edges.find((e) => e.from === "guild" && e.to === "salt")?.label, "Uneasy truce");

  // Bookkeeper removes a relation; next turn notifies narrator once.
  const t2 = await turn(
    "The truce shatters",
    "The Guild breaks off the truce.",
    { name: "relations@1/remove", input: { from: "Tide Guild", to: "Salt Fangs" } },
  );
  assert.match(t2.narrator.at(-1)!.text, /Uneasy truce/);
  assert.deepEqual(t2.messages, ["Relation ended \u00b7 Tide Guild & Salt Fangs"]);
  assert.ok(!(await list()).edges.some((e) => e.from === "guild" && e.to === "salt"));

  // Self-relation and removing nonexistent relation are refused cleanly (via bookkeeper).
  await turn(
    "Nothing changes",
    "Quiet.",
    { name: "relations@1/set", input: { from: "su-yao", to: "Su Yao", label: "Self" } },
    { name: "relations@1/remove", input: { from: "su-yao", to: "salt" } },
  );
  assert.equal((await list()).edges.length, 3);
});

test("relations survive undo, second route, restart, download/restore, plugin off, bilingual checkPack, CLI and simple worlds", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "covel-b3-"));
  t.after(() => rm(dir, { recursive: true }));
  const games = join(dir, "games.db");
  const { kernel, makeKernel, game, list, turn, panel } = await setup(
    {
      "official.relations": {
        entities: [
          { id: "a", name: "Alice", kind: "person" },
          { id: "b", name: "Harbor Watch", kind: "faction" },
        ],
        relations: [],
      },
    },
    { games },
  );

  // Entities with no relations yet show cleanly in panel.
  assert.deepEqual(await panel("en"), [
    { type: "card", title: "People & factions", rows: [{ name: "Alice", value: "Person" }, { name: "Harbor Watch", value: "Faction" }] },
  ]);

  await turn("Alice joins the Watch", "She signs on.", {
    name: "relations@1/set",
    input: { from: "a", to: "b", label: "Scout", attitude: "ally", mutual: false },
  });
  const step1 = game.steps().at(-1)!.seq;
  assert.equal((await list()).edges.length, 1);

  await turn("Alice quits", "She leaves.", { name: "relations@1/remove", input: { from: "a", to: "b" } });
  assert.equal((await list()).edges.length, 0);

  // Restart & download/restore preserve exact state.
  assert.equal((await list(await makeKernel().open("g"))).edges.length, 0);
  const restored = await restore(makeKernel(), findPacks(), await save(kernel, "g"));
  assert.equal((await list(restored)).edges.length, 0);

  // Undo restores the removed relation; second undo removes it again.
  assert.ok((await game.call("kernel@1/undo", null)).ok);
  assert.equal((await list()).edges.length, 1);
  assert.ok((await game.call("kernel@1/undo", null)).ok);
  assert.equal((await list()).edges.length, 0);

  // Second route via goto diverges cleanly.
  assert.ok((await game.call("kernel@1/goto", { step: step1 })).ok);
  assert.equal((await list()).edges.length, 1);
  await turn("Watch suspects Alice", "A rumor spreads.", {
    name: "relations@1/set",
    input: { from: "b", to: "a", label: "Suspects", attitude: "tense", mutual: false },
  });
  // Opposite directed edges A->B and B->A coexist cleanly.
  assert.equal((await list()).edges.length, 2);

  // Switching official.relations off leaves the story playable and hides the panel.
  assert.ok((await game.call("kernel@1/change", { off: ["official.relations"] })).ok);
  assert.deepEqual(await panel("en"), []);
  await turn("I walk on", "Quiet street.");

  // Invalid settings refused (duplicate ids, self-relation, alias self-relation).
  await assert.rejects(setup({ "official.relations": { entities: [{ id: "x", name: "X" }, { id: "x", name: "Y" }] } }), { code: "invalid_input" });
  await assert.rejects(setup({ "official.relations": { relations: [{ from: "Alice", to: "alice", label: "Self" }] } }), { code: "invalid_input" });
  await assert.rejects(
    setup({
      "official.relations": {
        entities: [{ id: "lin", name: "Lin", aliases: ["Captain Lin"] }],
        relations: [{ from: "lin", to: "Captain Lin", label: "Self" }],
      },
    }),
    { code: "invalid_input" },
  );

  // Shorthand initial relations reuse their node ids cleanly on later set calls.
  const shorthand = await setup({ "official.relations": { relations: [{ from: "Alice", to: "Bob", label: "Friend" }] } });
  await shorthand.turn("Alice joins the Guild", "She signs up.", {
    name: "relations@1/set",
    input: { from: "Alice", to: "Guild", label: "Member", toKind: "faction" },
  });
  const shorthandGraph = await shorthand.list();
  assert.equal(shorthandGraph.nodes.filter((n) => n.name === "Alice").length, 1);
  assert.equal(shorthandGraph.edges.length, 2);

  // Bilingual pack passes checkPack AND plays cleanly in CLI!
  const packsRoot = join(dir, "packs");
  const folder = join(packsRoot, "factions");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "entities.en.json"), JSON.stringify([
    { id: "su", name: "Su Yao", kind: "person" },
    { id: "guild", name: "Tide Guild", kind: "faction" },
  ]));
  await writeFile(join(folder, "entities.zh.json"), JSON.stringify([
    { id: "su", name: "\u82cf\u7a88", kind: "person" },
    { id: "guild", name: "\u9a8c\u6f6e\u5e08\u516c\u4f1a", kind: "faction" },
  ]));
  await writeFile(join(folder, "relations.en.json"), JSON.stringify([
    { from: "su", to: "guild", label: "Archivist", attitude: "ally", mutual: false },
  ]));
  await writeFile(join(folder, "relations.zh.json"), JSON.stringify([
    { from: "su", to: "guild", label: "\u6863\u6848\u5458", attitude: "ally", mutual: false },
  ]));
  await writeFile(join(folder, "world.json"), JSON.stringify({
    title: { en: "Factions", zh: "\u6d3e\u7cfb" },
    main: "official.narrator",
    plugins: ["official.narrator", "official.bookkeeper", "official.relations"],
    settings: {
      "official.narrator": { world: "Port politics." },
      "official.relations": {
        entities: { file: { en: "entities.en.json", zh: "entities.zh.json" } },
        relations: { file: { en: "relations.en.json", zh: "relations.zh.json" } },
      },
    },
  }));
  const checked = await checkPack(findPacks({ packs: packsRoot }), folder);
  assert.deepEqual(checked.problems, []);

  const cli = spawnSync(
    process.execPath,
    ["cli/play.ts", "--demo", "--new", "--world", "factions", "--packs", packsRoot, "--games", join(dir, "cli.db"), "--language", "en"],
    { input: "I observe the pier\n/quit\n", encoding: "utf8" },
  );
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /\[Relations\] Su Yao \u2192 Tide Guild Archivist \(Ally\)/);

  // Simple fixture mist-harbour & mistport stay completely unchanged (no Relations tab/card).
  for (const [name, folder] of [["mist-harbour", mistHarbourFolder], ["mistport", join(worldsFolder, "mistport")]] as const) {
    const { start } = await loadWorld(folder, "en");
    assert.ok(!start.plugins.includes("official.relations"));
    const app = createKernel({ plugins: [storageSqlite(":memory:"), modelDemo(), ...gamePlugins], texts: officialTexts });
    const w = await app.create({ id: name, ...start, first: undefined });
    await w.resume();
    assert.ok(!(await w.views()).some((v) => v.plugin === "official.relations"));
  }
});

test("revealing a hidden entity supersedes its configured mutual edge, >100 entities chunk cleanly, and dense SVG arrows never reverse", async () => {
  // 1. Revealing hidden entity B via set(A -> B) supersedes configured A <-> B and undo re-hides B cleanly.
  const hiddenEdge = await setup({
    "official.relations": {
      entities: [
        { id: "a", name: "Alice", kind: "person" },
        { id: "b", name: "Broker", kind: "person", hidden: true },
      ],
      relations: [{ from: "a", to: "b", label: "Old partners", attitude: "friendly", mutual: true }],
    },
  });
  assert.deepEqual((await hiddenEdge.list()).nodes.map((n) => n.id), ["a"]);
  assert.deepEqual((await hiddenEdge.list()).edges, []);

  await hiddenEdge.turn("Broker betrays Alice", "She spots him at the dock.", {
    name: "relations@1/set",
    input: { from: "a", to: "Broker", label: "Hunts", attitude: "hostile", mutual: false },
  });
  const afterReveal = await hiddenEdge.list();
  assert.deepEqual(afterReveal.nodes.map((n) => n.id), ["a", "b"]);
  assert.deepEqual(afterReveal.edges, [{ from: "a", to: "b", label: "Hunts", attitude: "hostile", mutual: false }]);

  // Undo re-hides B and restores the empty visible edge list.
  assert.ok((await hiddenEdge.game.call("kernel@1/undo", null)).ok);
  assert.deepEqual((await hiddenEdge.list()).nodes.map((n) => n.id), ["a"]);
  assert.deepEqual((await hiddenEdge.list()).edges, []);

  // 2. 100 -> 101 edgeless entities chunk cleanly into [100] then [100, 1] cards.
  const entities100 = Array.from({ length: 100 }, (_, i) => ({ id: `e-${i}`, name: `Entity ${i + 1}`, kind: "person" as const }));
  const crowd = await setup({ "official.relations": { entities: entities100, relations: [] } });
  const cards100 = await crowd.panel("en");
  assert.equal(cards100.length, 1);
  assert.equal(cards100[0]!.type === "card" ? cards100[0]!.rows.length : 0, 100);
  assert.ok(
    (await crowd.game.call("kernel@1/change", {
      add: { "official.relations": { entities: [{ id: "e-100", name: "Entity 101", kind: "person" }] } },
    })).ok,
  );
  const cards101 = await crowd.panel("en");
  assert.deepEqual(
    cards101.map((b) => (b.type === "card" ? b.rows.length : 0)),
    [100, 1],
  );

  // 3. Dense 16-node graph keeps directed edge path oriented from source toward target (never reversed).
  type StubEl = {
    tag: string;
    attrs: Record<string, string>;
    children: (StubEl | string)[];
    className?: string;
    setAttribute(k: string, v: string): void;
    append(...kids: (StubEl | string)[]): void;
    addEventListener(): void;
  };
  const makeStub = (tag: string): StubEl => {
    const node: StubEl = {
      tag,
      attrs: {},
      children: [],
      setAttribute(k, v) { node.attrs[k] = v; },
      append(...kids) { node.children.push(...kids); },
      addEventListener() {},
    };
    return node;
  };
  const prevDoc = globalThis.document;
  (globalThis as unknown as { document: unknown }).document = {
    createElement: (tag: string) => makeStub(tag),
    createElementNS: (_ns: string, tag: string) => makeStub(tag),
  };
  try {
    const nodes = Array.from({ length: 16 }, (_, i) => ({ id: `n${i}`, name: `Node ${i}`, kind: "person" as const }));
    const root = drawRelationsGraph({ nodes, edges: [{ from: "n4", to: "n5", label: "Watch", attitude: "tense", mutual: false }] }, "Relations") as unknown as StubEl;
    const findAll = (el: StubEl, pred: (e: StubEl) => boolean): StubEl[] => [
      ...(pred(el) ? [el] : []),
      ...el.children.flatMap((c) => (typeof c === "string" ? [] : findAll(c, pred))),
    ];
    const nodePos = (id: string) => {
      const g = findAll(root, (e) => e.attrs["data-node"] === id)[0]!;
      const m = /translate\(([^,]+),\s*([^)]+)\)/.exec(g.attrs.transform ?? "")!;
      return { x: Number(m[1]), y: Number(m[2]) };
    };
    const a = nodePos("n4");
    const b = nodePos("n5");
    const edgePath = findAll(root, (e) => e.tag === "path" && Boolean(e.attrs["marker-end"]))[0]!;
    const m = /^M\s+([\d.-]+)\s+([\d.-]+)\s+L\s+([\d.-]+)\s+([\d.-]+)$/.exec(edgePath.attrs.d ?? "")!;
    const [sx, sy, ex, ey] = m.slice(1).map(Number) as [number, number, number, number];
    const dot = (ex - sx) * (b.x - a.x) + (ey - sy) * (b.y - a.y);
    assert.ok(dot > 0, `expected edge n4->n5 to keep forward direction, got d="${edgePath.attrs.d}"`);
  } finally {
    (globalThis as unknown as { document: unknown }).document = prevDoc;
  }
});
