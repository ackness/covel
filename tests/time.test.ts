import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { createKernel, definePlugin, every, type Json } from "#kernel";
import { after } from "#contracts/after";
import { changes } from "#contracts/changes";
import { model } from "#contracts/model";
import { values } from "#contracts/values";
import { loadPlugins } from "../cli/plugins.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";

const { plugins: gamePlugins, texts: officialTexts } = await loadPlugins();

test("after@1 runs sequentially after reviewers without conflicting with bookkeeper plot changes", async () => {
  const seen: string[] = [];
  const scripted = definePlugin({ id: "test.model", scope: "host" }).provide(model, {
    async text({ purpose }) {
      const toolCalls = purpose === "judge" ? [{ name: "plot@1/happened", input: { id: "spoken" } }] : [];
      return { model: "test", text: purpose === "judge" ? "none" : "You speak.", toolCalls, usage: { input: 0, cached: 0, output: 0 } };
    },
  });
  const counter = definePlugin({
    id: "test.counter",
    uses: { listeners: every(changes) },
    state: { turns: z.int().default(0) },
  })
    .provide(values, { values: async (_, ctx) => ({ turns: await ctx.state.get("turns") }) })
    .provide(after, {
      async after({ news, story }, ctx) {
        seen.push(`${news}|${story}`);
        if (!news.startsWith("[player]")) return null;
        const before = await ctx.state.get("turns");
        const now = before + 1;
        await ctx.state.set("turns", now);
        for (const listener of ctx.use.listeners) await listener.changed({ id: "turns", before, now });
        return null;
      },
    });
  const kernel = createKernel({ plugins: [storageSqlite(":memory:"), scripted, counter, ...gamePlugins], texts: officialTexts });
  const points: Json = [
    { id: "spoken", quest: "Talk", goal: "Speak once", when: "The player spoke." },
    { id: "passed", quest: "Wait", goal: "Let a turn pass", if: { turns: { min: 1 } } },
  ];
  const game = await kernel.create({
    id: "g",
    main: "official.narrator",
    plugins: ["official.narrator", "official.bookkeeper", "official.plot", "test.counter"],
    settings: { "official.plot": { points } },
  });
  await game.resume();
  assert.ok((await game.call("main@1/respond", { text: "Hello" })).ok);
  assert.deepEqual(seen, ['[event] {"reason":"start"}|You speak.', "[player] Hello|You speak."]);
  const panel = (await game.views()).map((view) => game.render(view));
  assert.deepEqual(panel, [
    { type: "card", title: "Talk (1/1)", rows: [{ name: "Speak once", value: "done" }] },
    { type: "card", title: "Wait (1/1)", rows: [{ name: "Let a turn pass", value: "done" }] },
  ]);
});
