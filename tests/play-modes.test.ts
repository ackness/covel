import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createKernel, definePlugin, type Json } from "#kernel";
import { model, type Message } from "#contracts/model";
import { findPacks } from "../cli/packs.ts";
import { loadPlugins } from "../cli/plugins.ts";
import { restore, save } from "../cli/program.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";

const { plugins: gamePlugins, texts: officialTexts } = await loadPlugins();
const usage = { input: 20, cached: 0, output: 15 };

test("official.narrator-cast voices addressed and rotating characters with per-actor append-only prefixes, scene filtering, and undo", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "covel-b10-cast-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const games = join(dir, "games.db");
  const actorCalls: { speaker: string; messages: Message[] }[] = [];
  let failSpeaker: string | undefined;

  const scripted = definePlugin({ id: "test.cast-model", scope: "host" }).provide(model, {
    async text({ purpose, messages }) {
      if (purpose === "judge") return { model: "test", text: "none", toolCalls: [], usage };
      if (purpose === "actor") {
        const sys = messages[0]!.text;
        const speaker = /ONLY as (.+?) in/.exec(sys)?.[1] ?? "unknown";
        actorCalls.push({ speaker, messages: structuredClone(messages) });
        if (speaker === failSpeaker) throw new Error("actor down");
        return { model: "test", text: `"${speaker} responds (${messages.length})."`, toolCalls: [], usage };
      }
      return { model: "test", text: "Fallback narrator line.", toolCalls: [], usage };
    },
  });

  const makeKernel = () => createKernel({ plugins: [storageSqlite(games), scripted, ...gamePlugins], texts: officialTexts, random: () => 0.5 });
  const kernel = makeKernel();
  const game = await kernel.create({
    id: "cast-game",
    main: "official.narrator-cast",
    plugins: ["official.narrator-cast", "official.scene", "official.time"],
    language: "en",
    origin: { world: "mist-harbour", extensions: [] },
    settings: {
      "official.narrator-cast": {
        world: "Lantern pier at dusk.",
        maxSpeakers: 2,
        strategy: "mention",
        cast: [
          { id: "su", name: "Su Yao", aliases: ["Clerk"], voice: "Measured harbor clerk." },
          { id: "lin", name: "Captain Lin", aliases: ["Skipper"], voice: "Blunt smuggler." },
          { id: "ge", name: "Old Ge", voice: "Cautious boatman." },
        ],
      },
      "official.scene": {
        places: [{ id: "pier", name: "Pier" }],
        cast: [
          { id: "su", name: "Su Yao" },
          { id: "lin", name: "Captain Lin" },
          { id: "ge", name: "Old Ge" },
        ],
        start: { place: "pier", present: ["su", "lin"] },
      },
    },
  });
  await game.resume();
  // Only present scene cast (su, lin) speak on opening (Old Ge is absent from scene).
  assert.deepEqual(actorCalls.map((c) => c.speaker), ["Su Yao", "Captain Lin"]);
  const suFirst = structuredClone(actorCalls[0]!.messages);

  // Addressing Captain Lin by alias ("Skipper") makes him speak first; Su Yao speaks second and preserves her append-only prefix.
  actorCalls.length = 0;
  const r1 = await game.call("main@1/respond", { text: "Skipper, is the boat ready?" });
  assert.ok(r1.ok);
  assert.deepEqual(actorCalls.map((c) => c.speaker), ["Captain Lin", "Su Yao"]);
  const suSecond = actorCalls[1]!.messages;
  assert.deepEqual(suSecond.slice(0, suFirst.length), suFirst, "Su Yao prompt prefix stays cache-stable");
  // Su Yao hears Captain Lin's response from earlier in the same turn.
  assert.match(suSecond.at(-1)!.text, /Captain Lin:/);
  // Output is formatted cleanly as Name: "..." lines for CLI, Read nameplates, and Stage view.
  const shown1 = game.steps().at(-1)!.shows.map((s) => game.render(s, "en"));
  assert.equal(shown1[0]!.type, "text");
  assert.match(shown1[0]!.text, /^Captain Lin: "Captain Lin responds[\s\S]*\n\nSu Yao: "Su Yao responds/);

  // Player setting maxSpeakers=1 via kernel@1/change bounds calls to 1 per turn and rotates without repeating last speaker.
  assert.ok((await game.call("kernel@1/change", { set: { "official.narrator-cast": { maxSpeakers: 1, strategy: "round-robin" } } })).ok);
  actorCalls.length = 0;
  assert.ok((await game.call("main@1/respond", { text: "I wait quietly." })).ok);
  assert.equal(actorCalls.length, 1);
  assert.equal(actorCalls[0]!.speaker, "Captain Lin", "rotates away from previous last speaker Su Yao");

  // Partial failure degrades cleanly to the remaining speaker when maxSpeakers=2.
  assert.ok((await game.call("kernel@1/change", { set: { "official.narrator-cast": { maxSpeakers: 2 } } })).ok);
  failSpeaker = "Su Yao";
  actorCalls.length = 0;
  assert.ok((await game.call("main@1/respond", { text: "Anyone hear that?" })).ok);
  const shownDegraded = game.steps().at(-1)!.shows.map((s) => game.render(s, "en"));
  assert.ok(shownDegraded[0]!.type === "text" && shownDegraded[0]!.text.startsWith("Captain Lin:"));
  failSpeaker = undefined;

  // Restart, download/restore, and undo preserve state cleanly.
  const reopened = await makeKernel().open("cast-game");
  assert.equal(reopened.steps().length, game.steps().length);
  const restored = await restore(makeKernel(), findPacks(), await save(kernel, "cast-game"));
  assert.equal(restored.steps().length, game.steps().length);
  const respondsBeforeUndo = game.steps().filter((s) => s.call.name === "main@1/respond").length;
  assert.ok((await game.call("kernel@1/undo", null)).ok);
  assert.equal(game.steps().filter((s) => s.call.name === "main@1/respond").length, respondsBeforeUndo - 1);
});

test("official.narrator-gm and official.narrator-spectator run cleanly behind main@1 with append-only prefixes, time hooks, and undo", async () => {
  const seen: { mode: string; messages: Message[] }[] = [];
  const makeModel = (mode: string) =>
    definePlugin({ id: `test.${mode}`, scope: "host" }).provide(model, {
      async text({ purpose, messages }) {
        if (purpose === "judge") return { model: "test", text: "none", toolCalls: [], usage };
        seen.push({ mode, messages: structuredClone(messages) });
        return { model: "test", text: mode === "gm" ? "Mira checks the lock and raises her lantern." : 'Su Yao: "The tide turns soon."', toolCalls: [], usage };
      },
    });

  // GM mode: human narrates as GM ([gm]), model plays the party; prompt prefix stays strictly append-only.
  const gmKernel = createKernel({ plugins: [storageSqlite(":memory:"), makeModel("gm"), ...gamePlugins], texts: officialTexts });
  const gmGame = await gmKernel.create({
    id: "gm1",
    main: "official.narrator-gm",
    plugins: ["official.narrator-gm", "official.time"],
    language: "en",
    settings: { "official.narrator-gm": { world: "Salt crypts.", party: "Mira the scout." } },
  });
  await gmGame.resume();
  const gm0 = structuredClone(seen.at(-1)!.messages);
  assert.match(gm0[0]!.text, /Game Master/);
  assert.match(gm0[0]!.text, /Mira the scout/);
  assert.ok((await gmGame.call("main@1/respond", { text: "A cold draft whistles from the iron grate." })).ok);
  const gm1 = seen.at(-1)!.messages;
  assert.deepEqual(gm1.slice(0, gm0.length), gm0);
  assert.match(gm1.at(-1)!.text, /^\[gm\] A cold draft whistles/);

  // Spectator mode: autonomous beats ([spectator]), Continue idea chip, time advances via after@1, undo works.
  const spKernel = createKernel({ plugins: [storageSqlite(":memory:"), makeModel("spectator"), ...gamePlugins], texts: officialTexts });
  const spGame = await spKernel.create({
    id: "sp1",
    main: "official.narrator-spectator",
    plugins: ["official.narrator-spectator", "official.time"],
    language: "en",
    settings: { "official.narrator-spectator": { world: "Quiet harbor." } },
  });
  await spGame.resume();
  const ideas = (await spGame.views()).filter((v) => v.place === "ideas").map((v) => spGame.render(v, "en"));
  assert.ok(ideas.some((b) => b.type === "choices" && b.options.some((o) => o.label === "Continue story")));
  const sp0 = structuredClone(seen.at(-1)!.messages);
  assert.match(sp0[0]!.text, /spectator/i);
  assert.ok((await spGame.call("main@1/respond", { text: "Continue the story." })).ok);
  const sp1 = seen.at(-1)!.messages;
  assert.deepEqual(sp1.slice(0, sp0.length), sp0);
  assert.match(sp1.at(-1)!.text, /^\[spectator\] Continue the story\./);
  assert.ok((await spGame.call("kernel@1/undo", null)).ok);
});
