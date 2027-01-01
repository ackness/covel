import assert from "node:assert/strict";
import { test } from "node:test";
import type { Json } from "#kernel";
import { createPluginHarness } from "./plugin-harness.ts";

type Graph = {
  nodes: { id: string; name: string; kind: "person" | "faction"; about?: string }[];
  edges: { from: string; to: string; label: string; attitude: string; mutual: boolean; note?: string }[];
};

async function relHarness(settings: Record<string, Json>, language = "en") {
  const h = await createPluginHarness(
    { "official.relations": settings },
    { language, plugins: ["official.narrator", "official.bookkeeper", "official.relations"] },
  );
  const list = async (target = h.game) => {
    const res = await target.call("relations@1/list", null);
    assert.ok(res.ok, JSON.stringify(res));
    return res.value as Graph;
  };
  const panel = async (lang = language, target = h.game) =>
    (await h.viewsOf(target, lang, "panel")).map((v) => v.block);
  return { ...h, list, panel };
}

test("relations hide secrets, localize panels, keep prompt prefix stable, and update/remove via bookkeeper", async () => {
  const h = await relHarness({
    entities: [
      { id: "su-yao", name: "Su Yao", kind: "person", aliases: ["Archivist"], about: "Guild archivist." },
      { id: "guild", name: "Tide Guild", kind: "faction", about: "Appraisers." },
      { id: "salt", name: "Salt Fangs", kind: "faction", about: "Smugglers." },
      { id: "cult", name: "Sunken Bell", kind: "faction", hidden: true, about: "Secret sect." },
    ],
    relations: [
      { from: "su-yao", to: "guild", label: "Archivist", attitude: "ally", mutual: false, note: "Keeps the ledgers." },
      { from: "guild", to: "salt", label: "Rivals", attitude: "hostile", mutual: true },
      { from: "salt", to: "cult", label: "Secret pact", attitude: "ally", mutual: true, hidden: true },
    ],
  });

  // Hidden entity & relation never leak to list, panel, or narrator opening.
  const init = await h.list();
  assert.deepEqual(init.nodes.map((n) => `${n.id}:${n.kind}`), ["su-yao:person", "guild:faction", "salt:faction"]);
  assert.equal(init.edges.length, 2);
  const openMsgs = structuredClone(h.asked.find((r) => r.purpose === "narrate")!.messages);
  assert.doesNotMatch(openMsgs[0]!.text, /Tide Guild/);
  assert.match(openMsgs.at(-1)!.text, /Su Yao \u2192 Tide Guild: Archivist \(Ally\) \u2014 Keeps the ledgers\./);
  assert.doesNotMatch(openMsgs.at(-1)!.text, /Sunken Bell|Secret pact/);

  assert.equal(((await h.panel("en"))[0] as { title: string }).title, "Relations");
  assert.equal(((await h.panel("zh-CN"))[0] as { title: string }).title, "\u5173\u7cfb");
  assert.equal(((await h.panel("ja"))[0] as { title: string }).title, "\u95a2\u4fc2");

  // Alias match, new person, hidden entity reveal, edge supersede, prefix stability, remove, and invalid self-relation refusal.
  const t1 = await h.turn(
    "Broker truce", "Guild and Salt Fangs pause.",
    { name: "relations@1/set", input: { from: "Archivist", to: "Iron Meg", label: "Informant", attitude: "friendly", mutual: true, toKind: "person", note: "Shared dock patrol." } },
    { name: "relations@1/set", input: { from: "guild", to: "salt", label: "Uneasy truce", attitude: "tense", mutual: true } },
    { name: "relations@1/set", input: { from: "salt", to: "Sunken Bell", label: "Smuggling pact", attitude: "ally", mutual: true } },
  );
  const judge1 = h.asked.find((r) => r.purpose === "judge")!.messages.at(-1)!.text;
  assert.match(judge1, /Su Yao -> Tide Guild: Archivist \(ally\) - Keeps the ledgers\./);
  assert.doesNotMatch(judge1, /Sunken Bell|Secret pact/);
  assert.deepEqual(t1.narrateMessages.slice(0, openMsgs.length), openMsgs);
  assert.equal(t1.narrator, "[player] Broker truce");
  assert.deepEqual(t1.messages, [
    "Relation \u00b7 Su Yao & Iron Meg: Informant",
    "Relation \u00b7 Tide Guild & Salt Fangs: Uneasy truce",
    "Relation \u00b7 Salt Fangs & Sunken Bell: Smuggling pact",
  ]);
  const after = await h.list();
  assert.ok(after.nodes.some((n) => n.id === "cult") && after.nodes.some((n) => n.name === "Iron Meg"));
  assert.equal(after.edges.filter((e) => e.from === "guild" && e.to === "salt").length, 1);

  const t2 = await h.turn("Truce breaks", "Broken.", { name: "relations@1/remove", input: { from: "Tide Guild", to: "Salt Fangs" } });
  const judge2 = h.asked.filter((r) => r.purpose === "judge").at(-1)!.messages.at(-1)!.text;
  assert.match(judge2, /Su Yao <-> Iron Meg: Informant \(friendly\) - Shared dock patrol\./);
  assert.match(t2.narrator, /Uneasy truce/);
  assert.ok(!(await h.list()).edges.some((e) => e.from === "guild" && e.to === "salt"));

  await h.turn("No-op", "Quiet.", { name: "relations@1/set", input: { from: "su-yao", to: "Su Yao", label: "Self" } }, { name: "relations@1/remove", input: { from: "su-yao", to: "salt" } });
  assert.equal((await h.list()).edges.length, 3);
});

test("relations handle directed coexistence, reveal-supersedes-mutual, >100 chunking, validation, undo/branch/restore, and disable", async () => {
  // Invalid settings refused.
  for (const bad of [
    { entities: [{ id: "x", name: "X" }, { id: "x", name: "Y" }] },
    { relations: [{ from: "Alice", to: "alice", label: "Self" }] },
    { entities: [{ id: "lin", name: "Lin", aliases: ["Captain Lin"] }], relations: [{ from: "lin", to: "Captain Lin", label: "Self" }] },
  ] as Record<string, Json>[]) {
    await assert.rejects(relHarness(bad), { code: "invalid_input" });
  }

  // Edgeless entities, directed A->B + B->A coexistence, undo, goto, restore, and plugin off.
  const h = await relHarness({ entities: [{ id: "a", name: "Alice", kind: "person" }, { id: "b", name: "Harbor Watch", kind: "faction" }], relations: [] });
  assert.deepEqual(await h.panel(), [{ type: "card", title: "People & factions", rows: [{ name: "Alice", value: "Person" }, { name: "Harbor Watch", value: "Faction" }] }]);
  await h.turn("Join", "Signs on.", { name: "relations@1/set", input: { from: "a", to: "b", label: "Scout", attitude: "ally", mutual: false } });
  const step1 = h.game.steps().at(-1)!.seq;
  await h.turn("Quit", "Leaves.", { name: "relations@1/remove", input: { from: "a", to: "b" } });
  assert.equal((await h.list(await h.roundTrip("rel-copy"))).edges.length, 0);
  assert.ok((await h.game.call("kernel@1/undo", null)).ok);
  assert.equal((await h.list()).edges.length, 1);
  assert.ok((await h.game.call("kernel@1/goto", { step: step1 })).ok);
  await h.turn("Suspects", "Rumor.", { name: "relations@1/set", input: { from: "b", to: "a", label: "Suspects", attitude: "tense", mutual: false } });
  assert.equal((await h.list()).edges.length, 2);
  assert.ok((await h.game.call("kernel@1/change", { off: ["official.relations"] })).ok);
  assert.deepEqual(await h.panel(), []);

  // Shorthand relations reuse node ids; revealing hidden entity supersedes configured mutual edge & undo re-hides cleanly.
  const sh = await relHarness({ relations: [{ from: "Alice", to: "Bob", label: "Friend" }] });
  await sh.turn("Join", "Signed.", { name: "relations@1/set", input: { from: "Alice", to: "Guild", label: "Member", toKind: "faction" } });
  assert.equal((await sh.list()).nodes.filter((n) => n.name === "Alice").length, 1);

  const hid = await relHarness({
    entities: [{ id: "a", name: "Alice", kind: "person" }, { id: "b", name: "Broker", kind: "person", hidden: true }],
    relations: [{ from: "a", to: "b", label: "Old partners", attitude: "friendly", mutual: true }],
  });
  assert.deepEqual((await hid.list()).edges, []);
  await hid.turn("Betray", "Spotted.", { name: "relations@1/set", input: { from: "a", to: "Broker", label: "Hunts", attitude: "hostile", mutual: false } });
  assert.deepEqual((await hid.list()).edges, [{ from: "a", to: "b", label: "Hunts", attitude: "hostile", mutual: false }]);
  assert.ok((await hid.game.call("kernel@1/undo", null)).ok);
  assert.deepEqual((await hid.list()).nodes.map((n) => n.id), ["a"]);
  assert.deepEqual((await hid.list()).edges, []);

  // 100 -> 101 edgeless entities chunk into [100] then [100, 1].
  const crowd = await relHarness({ entities: Array.from({ length: 100 }, (_, i) => ({ id: `e-${i}`, name: `Entity ${i + 1}`, kind: "person" })), relations: [] });
  assert.deepEqual((await crowd.panel()).map((b) => (b.type === "card" ? b.rows.length : 0)), [100]);
  assert.ok((await crowd.game.call("kernel@1/change", { add: { "official.relations": { entities: [{ id: "e-100", name: "Entity 101", kind: "person" }] } } })).ok);
  assert.deepEqual((await crowd.panel()).map((b) => (b.type === "card" ? b.rows.length : 0)), [100, 1]);

  // Directed edge keys with ">" in ids never collide; legacy stored edge/tombstone keys stay compatible.
  const sep = await relHarness({
    entities: [
      { id: "a>b", name: "A>B", kind: "person" },
      { id: "c", name: "C", kind: "person" },
      { id: "a", name: "A", kind: "person" },
      { id: "b>c", name: "B>C", kind: "person" },
    ],
    relations: [
      { from: "a>b", to: "c", label: "First", attitude: "ally", mutual: false },
      { from: "a", to: "b>c", label: "Second", attitude: "hostile", mutual: false },
    ],
  });
  assert.equal((await sep.list()).edges.length, 2);
  await sep.turn("End first", "Ended.", { name: "relations@1/remove", input: { from: "a>b", to: "c" } });
  assert.deepEqual((await sep.list()).edges, [{ from: "a", to: "b>c", label: "Second", attitude: "hostile", mutual: false }]);

  const leg = await relHarness({
    entities: [{ id: "a", name: "Alice" }, { id: "b", name: "Bob" }, { id: "c", name: "Cara" }],
    relations: [{ from: "b", to: "a", label: "Old", attitude: "tense", mutual: false }],
  });
  await leg.turn("Link", "Linked.", { name: "relations@1/set", input: { from: "a", to: "b", label: "Trusts", attitude: "friendly", mutual: false } });
  const savedSteps = structuredClone(await leg.kernel.save("g"));
  const edgeChange = savedSteps.at(-1)!.changes.findLast((ch) => ch.plugin === "official.relations" && ch.key === "edges")!;
  edgeChange.value = {
    "a>b": { from: "a", to: "b", label: "Trusts", attitude: "friendly", mutual: false },
    "b>a": { from: "a", to: "b", label: "", attitude: "neutral", mutual: false, removed: true },
    "a<>c": { from: "a", to: "c", label: "Allies", attitude: "ally", mutual: true },
  };
  const restoredLeg = await leg.makeKernel().restore("leg-copy", savedSteps);
  assert.deepEqual((await leg.list(restoredLeg)).edges, [
    { from: "a", to: "b", label: "Trusts", attitude: "friendly", mutual: false },
    { from: "a", to: "c", label: "Allies", attitude: "ally", mutual: true },
  ]);

  // Indexed graph reconstruction preserves configured IDs, alias precedence, and hidden-node filtering at scale.
  const manyEntities = [
    ...Array.from({ length: 150 }, (_, i) => ({ id: `ent-${i}`, name: `Person ${i}`, aliases: [`Alias ${i}`], kind: "person" as const })),
    { id: "shadow", name: "Shadow", aliases: ["Hidden Alias"], kind: "person" as const, hidden: true },
  ];
  const manyRels = [
    ...Array.from({ length: 149 }, (_, i) => ({ from: `alias ${i}`, to: `ent-${i + 1}`, label: `Link ${i}`, attitude: "neutral" as const, mutual: false })),
    { from: "ent-0", to: "Hidden Alias", label: "Secret", attitude: "hostile" as const, mutual: true },
  ];
  const scaled = await relHarness({ entities: manyEntities, relations: manyRels });
  const scaledGraph = await scaled.list();
  assert.equal(scaledGraph.nodes.length, 150);
  assert.equal(scaledGraph.edges.length, 149);
  assert.equal(scaledGraph.edges[0]!.from, "ent-0");
  assert.ok(!scaledGraph.nodes.some((n) => n.id === "shadow"));
});
