import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { createKernel, definePlugin, type Json } from "#kernel";
import { model, type Message } from "#contracts/model";
import { checkPack } from "../cli/check.ts";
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
  let abortOnSpeaker: (() => void) | undefined;

  const scripted = definePlugin({ id: "test.cast-model", scope: "host" }).provide(model, {
    async text({ purpose, messages }, ctx) {
      if (purpose === "judge") return { model: "test", text: "none", toolCalls: [], usage };
      if (purpose === "actor") {
        const sys = messages[0]!.text;
        const speaker = /ONLY as (.+?) in/.exec(sys)?.[1] ?? "unknown";
        actorCalls.push({ speaker, messages: structuredClone(messages) });
        if (abortOnSpeaker) {
          const stop = abortOnSpeaker;
          abortOnSpeaker = undefined;
          stop();
          if (ctx.signal.aborted) throw new Error("aborted");
        }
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
    plugins: ["official.narrator-cast", "official.scene", "official.time", "official.sheet"],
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
      "official.sheet": {
        values: [{ id: "tide", name: "Tide", rule: "Harbor tide height", start: 3, min: 0, max: 10 }],
      },
    },
  });
  await game.resume();
  // Only present scene cast (su, lin) speak on opening (Old Ge is absent from scene); both receive initial Tide fact.
  assert.deepEqual(actorCalls.map((c) => c.speaker), ["Su Yao", "Captain Lin"]);
  assert.match(actorCalls[0]!.messages.at(-1)!.text, /Tide/);
  assert.match(actorCalls[1]!.messages.at(-1)!.text, /Tide/);
  const suFirst = structuredClone(actorCalls[0]!.messages);

  // Addressing Captain Lin by alias ("Skipper") makes him speak first; Su Yao speaks second and preserves her append-only prefix.
  actorCalls.length = 0;
  const r1 = await game.call("main@1/respond", { text: "Skipper, is the boat ready?" });
  assert.ok(r1.ok);
  assert.deepEqual(actorCalls.map((c) => c.speaker), ["Captain Lin", "Su Yao"]);
  const suSecond = actorCalls[1]!.messages;
  assert.deepEqual(suSecond.slice(0, suFirst.length), suFirst, "Su Yao prompt prefix stays cache-stable");
  assert.doesNotMatch(suSecond.at(-1)!.text, /Tide/, "unchanged facts are not repeated to speakers who already heard them");
  // Su Yao hears Captain Lin's response from earlier in the same turn.
  assert.match(suSecond.at(-1)!.text, /Captain Lin:/);
  // Output is formatted cleanly as Name: "..." lines for CLI, Read nameplates, and Stage view.
  const shown1 = game.steps().at(-1)!.shows.map((s) => game.render(s, "en"));
  assert.equal(shown1[0]!.type, "text");
  assert.match(shown1[0]!.text, /^Captain Lin: "Captain Lin responds[\s\S]*\n\nSu Yao: "Su Yao responds/);

  // A 3rd actor (Old Ge) rotating in on Turn 2 receives existing world facts (Tide + current time) on his first spoken turn.
  const rotGame = await makeKernel().create({
    id: "cast-rotate",
    main: "official.narrator-cast",
    plugins: ["official.narrator-cast", "official.time", "official.sheet"],
    language: "en",
    settings: {
      "official.narrator-cast": {
        world: "Lantern pier.",
        maxSpeakers: 2,
        strategy: "round-robin",
        cast: [
          { id: "su", name: "Su Yao", voice: "Clerk." },
          { id: "lin", name: "Captain Lin", voice: "Smuggler." },
          { id: "ge", name: "Old Ge", voice: "Boatman." },
        ],
      },
      "official.sheet": {
        values: [{ id: "tide", name: "Tide", rule: "Harbor tide height", start: 4, min: 0, max: 10 }],
      },
    },
  });
  actorCalls.length = 0;
  await rotGame.resume();
  assert.deepEqual(actorCalls.map((c) => c.speaker), ["Su Yao", "Captain Lin"]);
  actorCalls.length = 0;
  assert.ok((await rotGame.call("main@1/respond", { text: "What is the tide?" })).ok);
  assert.equal(actorCalls[0]!.speaker, "Old Ge");
  assert.match(actorCalls[0]!.messages.at(-1)!.text, /Tide.*4/, "3rd actor entering on Turn 2 receives established sheet facts");
  assert.match(actorCalls[0]!.messages.at(-1)!.text, /Morning/, "3rd actor receives current time fact");

  // Stopping mid-turn aborts immediately without invoking subsequent speakers.
  actorCalls.length = 0;
  abortOnSpeaker = () => rotGame.stop();
  const aborted = await rotGame.call("main@1/respond", { text: "Hold everything." });
  assert.equal(aborted.ok, false);
  assert.equal(aborted.error.code, "cancelled");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(actorCalls.length, 1, "Stop halts after aborted actor with zero follow-up model calls");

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
  let attemptCheck = false;
  const makeModel = (mode: string) =>
    definePlugin({ id: `test.${mode}`, scope: "host" }).provide(model, {
      async text({ purpose, messages, tools }) {
        if (purpose === "judge") {
          if (attemptCheck && tools.some((t) => t.name === "check@1/attempt")) {
            attemptCheck = false;
            return { model: "test", text: "", toolCalls: [{ name: "check@1/attempt", input: { what: "Pick the rusted lock", difficulty: "normal" } }], usage };
          }
          return { model: "test", text: "none", toolCalls: [], usage };
        }
        seen.push({ mode, messages: structuredClone(messages) });
        return { model: "test", text: mode === "gm" ? "Mira checks the lock and raises her lantern." : 'Su Yao: "The tide turns soon."', toolCalls: [], usage };
      },
    });

  const timePart = async (g: Awaited<ReturnType<ReturnType<typeof createKernel>["create"]>>) => {
    const cards = (await g.views()).filter((v) => v.place === "panel").map((v) => g.render(v, "en"));
    const card = cards.find((b) => b.type === "card" && b.title === "Time");
    return card?.type === "card" ? card.rows.find((r) => r.name === "Time of day")?.value : undefined;
  };

  // GM mode: human narrates as GM ([gm]), model plays party, time advances via after@1, and check@1/attempt works.
  const gmKernel = createKernel({ plugins: [storageSqlite(":memory:"), makeModel("gm"), ...gamePlugins], texts: officialTexts, random: () => 0.7 });
  const gmGame = await gmKernel.create({
    id: "gm1",
    main: "official.narrator-gm",
    plugins: ["official.narrator-gm", "official.time", "official.checks", "official.bookkeeper"],
    language: "en",
    settings: { "official.narrator-gm": { world: "Salt crypts.", party: "Mira the scout." } },
  });
  await gmGame.resume();
  assert.equal(await timePart(gmGame), "Morning");
  const gm0 = structuredClone(seen.at(-1)!.messages);
  assert.match(gm0[0]!.text, /Game Master/);
  assert.match(gm0[0]!.text, /Mira the scout/);
  attemptCheck = true;
  assert.ok((await gmGame.call("main@1/respond", { text: "A cold draft whistles from the locked iron grate." })).ok);
  const gmTurn = seen.at(-2)!.messages;
  const gmAfterCheck = seen.at(-1)!.messages;
  assert.deepEqual(gmTurn.slice(0, gm0.length), gm0);
  assert.match(gmTurn.at(-1)!.text, /^\[gm\] A cold draft whistles/);
  assert.deepEqual(gmAfterCheck.slice(0, gmTurn.length), gmTurn);
  assert.match(gmAfterCheck.at(-1)!.text, /^\[event\] .*"reason":"check".*"Pick the rusted lock"/);
  assert.equal(await timePart(gmGame), "Afternoon", "official.time advances on GM turns");
  const gmShows = gmGame.steps().flatMap((step) => step.shows.map((s) => gmGame.render(s, "en")));
  assert.ok(gmShows.some((b) => b.type === "card" && b.title.includes("Pick the rusted lock")), "check@1/attempt succeeds in GM mode");

  // Spectator mode: autonomous beats ([spectator]), Continue idea chip, time advances via after@1, undo reverts time.
  const spKernel = createKernel({ plugins: [storageSqlite(":memory:"), makeModel("spectator"), ...gamePlugins], texts: officialTexts });
  const spGame = await spKernel.create({
    id: "sp1",
    main: "official.narrator-spectator",
    plugins: ["official.narrator-spectator", "official.time"],
    language: "en",
    settings: { "official.narrator-spectator": { world: "Quiet harbor." } },
  });
  await spGame.resume();
  assert.equal(await timePart(spGame), "Morning");
  const ideas = (await spGame.views()).filter((v) => v.place === "ideas").map((v) => spGame.render(v, "en"));
  assert.ok(ideas.some((b) => b.type === "choices" && b.options.some((o) => o.label === "Continue story")));
  const sp0 = structuredClone(seen.at(-1)!.messages);
  assert.match(sp0[0]!.text, /spectator/i);
  assert.ok((await spGame.call("main@1/respond", { text: "Continue the story." })).ok);
  const sp1 = seen.at(-1)!.messages;
  assert.deepEqual(sp1.slice(0, sp0.length), sp0);
  assert.match(sp1.at(-1)!.text, /^\[spectator\] Continue the story\./);
  assert.equal(await timePart(spGame), "Afternoon", "official.time advances on Spectator turns");
  assert.ok((await spGame.call("kernel@1/undo", null)).ok);
  assert.equal(await timePart(spGame), "Morning", "undo reverts time cleanly in Spectator mode");
});

test("CLI /auto enforces 1..20 limit, stops on focus choices, and bilingual spectator/cast/gm packs pass checkPack", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "covel-b10-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const packsDir = join(dir, "packs");
  const root = resolve(import.meta.dirname, "..");

  const specDir = join(packsDir, "spectator-port");
  await mkdir(specDir, { recursive: true });
  await writeFile(
    join(specDir, "world.json"),
    JSON.stringify({
      title: { en: "Harbor Watch", zh: "\u6e2f\u53e3\u65c1\u89c2" },
      summary: { en: "Watch the harbor unfold.", zh: "\u65c1\u89c2\u6e2f\u53e3\u6545\u4e8b\u3002" },
      main: "official.narrator-spectator",
      plugins: ["official.narrator-spectator", "official.time"],
      settings: { "official.narrator-spectator": { world: { file: { en: "en.md", zh: "zh.md" } } } },
    }),
  );
  await writeFile(join(specDir, "en.md"), "Lanterns sway above the quay.");
  await writeFile(join(specDir, "zh.md"), "\u706f\u7b3c\u5728\u7801\u5934\u4e0a\u65b9\u6447\u66f3\u3002");

  const castDir = join(packsDir, "cast-port");
  await mkdir(castDir, { recursive: true });
  await writeFile(
    join(castDir, "world.json"),
    JSON.stringify({
      title: { en: "Harbor Voices", zh: "\u6e2f\u53e3\u7fa4\u50cf" },
      summary: { en: "Multiple voices.", zh: "\u591a\u89d2\u8272\u5bf9\u8bdd\u3002" },
      main: "official.narrator-cast",
      plugins: ["official.narrator-cast"],
      settings: {
        "official.narrator-cast": {
          world: { file: { en: "en.md", zh: "zh.md" } },
          cast: { file: { en: "cast.en.json", zh: "cast.zh.json" } },
        },
      },
    }),
  );
  await writeFile(join(castDir, "en.md"), "Evening on the dock.");
  await writeFile(join(castDir, "zh.md"), "\u7801\u5934\u7684\u508d\u665a\u3002");
  await writeFile(join(castDir, "cast.en.json"), JSON.stringify([{ id: "su", name: "Su Yao", voice: "Calm clerk." }]));
  await writeFile(join(castDir, "cast.zh.json"), JSON.stringify([{ id: "su", name: "\u82cf\u7a88", voice: "\u6c89\u7740\u7684\u4e66\u8bb0\u3002" }]));

  const gmDir = join(packsDir, "gm-port");
  await mkdir(gmDir, { recursive: true });
  await writeFile(
    join(gmDir, "world.json"),
    JSON.stringify({
      title: { en: "Harbor GM", zh: "\u6e2f\u53e3\u4e3b\u6301" },
      summary: { en: "You run the table.", zh: "\u7531\u4f60\u4e3b\u6301\u6545\u4e8b\u3002" },
      main: "official.narrator-gm",
      plugins: ["official.narrator-gm"],
      settings: { "official.narrator-gm": { world: { file: { en: "en.md", zh: "zh.md" } }, party: "Mira" } },
    }),
  );
  await writeFile(join(gmDir, "en.md"), "A foggy dock.");
  await writeFile(join(gmDir, "zh.md"), "\u96fe\u4e2d\u7801\u5934\u3002");

  const packs = findPacks({ packs: packsDir });
  for (const folder of [specDir, castDir, gmDir]) {
    const check = await checkPack(packs, folder, join(dir, "check.db"));
    assert.deepEqual(check.problems, [], `${folder}: ${check.problems.join("\n")}`);
  }

  // CLI /auto 3 advances exactly 3 steps; /auto 0 and /auto 21 are rejected cleanly.
  const cliDb = join(dir, "cli.db");
  const run = spawnSync(
    process.execPath,
    [join(root, "cli/play.ts"), "--demo", "--packs", packsDir, "--world", "spectator-port", "--language", "en", "--games", cliDb],
    { cwd: root, input: "/auto 0\n/auto 21\n/auto 3\n/quit\n", encoding: "utf8" },
  );
  assert.equal(run.status, 0, run.stderr);
  assert.equal((run.stdout.match(/That input does not fit/g) ?? []).length, 2);
  const autoMatches = run.stdout.match(/\[spectator\] Continue the story\./g) ?? [];
  assert.equal(autoMatches.length, 3);

  // CLI /auto stops immediately when a focus choice (character creation on mist-harbour) is active.
  const stopped = spawnSync(
    process.execPath,
    [join(root, "cli/play.ts"), "--demo", "--world", "mist-harbour", "--language", "en", "--games", join(dir, "mh.db")],
    { cwd: root, input: "/auto 3\n/quit\n", encoding: "utf8" },
  );
  assert.equal(stopped.status, 0, stopped.stderr);
  assert.doesNotMatch(stopped.stdout, /Continue the story/);
});
