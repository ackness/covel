import assert from "node:assert/strict";
import { test } from "node:test";
import { createKernel, definePlugin } from "#kernel";
import { model } from "#contracts/model";
import { loadPlugins } from "../cli/plugins.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";
import { versionsOf } from "../web/server.ts";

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
