import assert from "node:assert/strict";
import { test } from "node:test";
import { createKernel, definePlugin, type Step } from "#kernel";
import { model } from "#contracts/model";
import { loadPlugins } from "../cli/plugins.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";
import { indexVersions, versionsOf } from "../web/server.ts";

const { plugins: gamePlugins, texts: officialTexts } = await loadPlugins();
const usage = { input: 10, cached: 0, output: 10 };

test("versionsOf omits linear turns, groups rewritten and undone sibling replies, and targets latest route tips", async () => {
  let replyNum = 0;
  const fakeModel = definePlugin({ id: "test.versions-model", scope: "host" }).provide(model, {
    async text({ purpose }) {
      if (purpose === "judge") return { model: "test", text: "none", toolCalls: [], usage };
      replyNum += 1;
      return { model: "test", text: `Reply version #${replyNum}.`, toolCalls: [], usage };
    },
  });
  const kernel = createKernel({ plugins: [storageSqlite(":memory:"), fakeModel, ...gamePlugins], texts: officialTexts });
  const game = await kernel.create({
    id: "v1",
    main: "official.narrator",
    plugins: ["official.narrator"],
    language: "en",
    settings: { "official.narrator": { world: "Mist pier." } },
  });
  await game.resume();
  const opening = game.steps().at(-1)!;
  assert.equal(versionsOf(game.allSteps(), opening.seq, (s) => game.render(s, "en")), undefined);

  // First reply (linear) has no sibling versions.
  assert.ok((await game.call("main@1/respond", { text: "Walk left" })).ok);
  const v1Step = game.steps().at(-1)!;
  assert.equal(versionsOf(game.allSteps(), v1Step.seq, (s) => game.render(s, "en")), undefined);

  // Continue one more turn along v1 so v1 has a deeper tip.
  assert.ok((await game.call("main@1/respond", { text: "Climb the stairs" })).ok);
  const v1Tip = game.steps().at(-1)!;

  // Rewrite Turn 1 via goto(parent) + respond -> creates v2 sibling sharing the same real parent.
  assert.ok((await game.call("kernel@1/goto", { step: v1Step.parent! })).ok);
  assert.ok((await game.call("main@1/respond", { text: "Walk right" })).ok);
  const v2Step = game.steps().at(-1)!;

  // Undo v2 and send v3 -> all three share the same real parent despite chained goto/undo steps.
  assert.ok((await game.call("kernel@1/undo", null)).ok);
  assert.ok((await game.call("main@1/respond", { text: "Wait at the gate" })).ok);
  const v3Step = game.steps().at(-1)!;

  const versions = versionsOf(game.allSteps(), v3Step.seq, (s) => game.render(s, "en"));
  assert.ok(versions);
  assert.equal(versions.length, 3);
  assert.deepEqual(
    versions.map((v) => ({ seq: v.seq, target: v.target, said: v.said })),
    [
      { seq: v1Step.seq, target: v1Tip.seq, said: "Walk left" },
      { seq: v2Step.seq, target: v2Step.seq, said: "Walk right" },
      { seq: v3Step.seq, target: v3Step.seq, said: "Wait at the gate" },
    ],
  );
  assert.deepEqual(versions[0]!.texts, ["Reply version #2."]);
  assert.deepEqual(versions[1]!.texts, ["Reply version #4."]);
  assert.deepEqual(versions[2]!.texts, ["Reply version #5."]);

  // Switching to version 1 via target restores v1 AND its follow-up turn without losing v2 or v3.
  assert.ok((await game.call("kernel@1/goto", { step: versions[0]!.target })).ok);
  const activeSeqs = game.steps().map((s) => s.seq);
  assert.ok(activeSeqs.includes(v1Step.seq) && activeSeqs.includes(v1Tip.seq));
  const backVersions = versionsOf(game.allSteps(), v1Step.seq, (s) => game.render(s, "en"));
  assert.equal(backVersions?.length, 3);
  assert.equal(backVersions![2]!.target, v3Step.seq);

  // Non-story steps (kernel@1/change) are never mixed into reply versions.
  assert.ok((await game.call("kernel@1/goto", { step: v1Step.parent! })).ok);
  assert.ok((await game.call("kernel@1/change", { set: { "official.narrator": { length: "short" } } })).ok);
  const changeStep = game.steps().at(-1)!;
  assert.equal(versionsOf(game.allSteps(), changeStep.seq, (s) => game.render(s, "en")), undefined);
  assert.equal(versionsOf(game.allSteps(), v1Step.seq, (s) => game.render(s, "en"))?.length, 3);
});

test("indexVersions scales linearly on 4000-step logs and matches brute-force branching semantics exactly", () => {
  const mkStep = (seq: number, parent: number | null, name: string, text?: string, said?: string): Step => ({
    v: 1,
    seq,
    parent,
    time: "2026-01-01T00:00:00.000Z",
    call: {
      name,
      input: said !== undefined ? { text: said } : name === "kernel@1/goto" ? { step: parent } : null,
      from: { type: name === "kernel@1/create" ? "kernel" : "player", id: "local" },
      request: `r-${seq}`,
    },
    result: null,
    changes: [],
    shows: text !== undefined ? [{ plugin: "official.narrator", block: { type: "text", text } }] : [],
  });
  const render = (shown: Step["shows"][number]) => (shown.block.type === "text" && typeof shown.block.text === "string" ? { type: "text", text: shown.block.text } : { type: "other" });

  // 1. 4,000 linear steps indexed and queried in well under O(N^2) time.
  const linear: Step[] = [mkStep(0, null, "kernel@1/create")];
  for (let i = 1; i <= 4000; i++) linear.push(mkStep(i, i - 1, "main@1/respond", `Story ${i}`, `Say ${i}`));
  const t0 = performance.now();
  const lookupLinear = indexVersions(linear, render);
  for (let i = 0; i < linear.length; i++) assert.equal(lookupLinear(i), undefined);
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 250, `expected linear indexing of 4000 steps to stay fast, took ${elapsedMs.toFixed(1)}ms`);

  // 2. Complex multi-branch tree with chained goto/undo, nested sub-branches, and non-story steps.
  const tree: Step[] = [
    mkStep(0, null, "kernel@1/create"),
    mkStep(1, 0, "main@1/takeOver", "Opening"),
    mkStep(2, 1, "main@1/respond", "Branch A1", "A1"),
    mkStep(3, 2, "main@1/respond", "Branch A1-child1", "A1c1"),
    mkStep(4, 2, "kernel@1/goto"),
    mkStep(5, 4, "main@1/respond", "Branch A1-child2", "A1c2"),
    mkStep(6, 1, "kernel@1/goto"),
    mkStep(7, 6, "kernel@1/undo"), // chained BACK -> real parent is 1
    mkStep(8, 7, "main@1/respond", "Branch B1", "B1"),
    mkStep(9, 8, "kernel@1/change"), // non-story step under B1 still advances B1's newest tip
    mkStep(10, 6, "kernel@1/goto"),
    mkStep(11, 10, "main@1/respond", "Branch C1", "C1"),
    mkStep(12, 5, "kernel@1/goto"),
    mkStep(13, 12, "main@1/respond", "Branch A1-child2-grandchild", "A1c2g"),
  ];
  const indexed = indexVersions(tree, render);
  // Root sibling group under parent 1: seqs 2 (tip 13), 8 (tip 9), 11 (tip 11).
  assert.deepEqual(
    indexed(2)?.map((v) => ({ seq: v.seq, target: v.target, said: v.said })),
    [
      { seq: 2, target: 13, said: "A1" },
      { seq: 8, target: 9, said: "B1" },
      { seq: 11, target: 11, said: "C1" },
    ],
  );
  assert.deepEqual(indexed(8), indexed(2));
  assert.deepEqual(indexed(11), indexed(2));
  // Nested sibling group under parent 2: seqs 3 (tip 3) and 5 (tip 13).
  assert.deepEqual(
    indexed(3)?.map((v) => ({ seq: v.seq, target: v.target })),
    [
      { seq: 3, target: 3 },
      { seq: 5, target: 13 },
    ],
  );
  assert.deepEqual(indexed(5), indexed(3));
  // BACK, create, opening, non-story, and solo leaf steps have no versions.
  for (const seq of [0, 1, 4, 6, 7, 9, 10, 12, 13]) assert.equal(indexed(seq), undefined);
});
