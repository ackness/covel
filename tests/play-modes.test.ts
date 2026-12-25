import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { createKernel, definePlugin, type Json } from "#kernel";
import { facts } from "#contracts/facts";
import { model, type Message } from "#contracts/model";
import { checkPack } from "../cli/check.ts";
import { findPacks } from "../cli/packs.ts";
import { mistHarbourFolder } from "./fixtures.ts";
import { loadPlugins } from "../cli/plugins.ts";
import { restore, save } from "../cli/program.ts";
import { modelDemo } from "../plugins/model-demo/index.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";
import { createWeb } from "../web/server.ts";
import { cleanup, closeHttp } from "./cleanup.ts";

const { plugins: gamePlugins, texts: officialTexts } = await loadPlugins();
const usage = { input: 20, cached: 0, output: 15 };

test("official.narrator-cast voices addressed and rotating characters with per-actor append-only prefixes, scene filtering, and undo", async (t) => {
  const clean = cleanup(t);
  const dir = await mkdtemp(join(tmpdir(), "covel-b10-cast-"));
  clean.dir(dir);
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

  const makeKernel = () => {
    const sq = storageSqlite(games);
    clean.add(() => sq.close());
    return createKernel({ plugins: [sq, scripted, ...gamePlugins], texts: officialTexts, random: () => 0.5 });
  };
  const kernel = makeKernel();
  const game = await kernel.create({
    id: "cast-game",
    main: "official.narrator-cast",
    plugins: ["official.narrator-cast", "official.scene", "official.time", "official.sheet"],
    language: "en",
    origin: { world: "mistport", extensions: [] },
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
  const clean = cleanup(t);
  const dir = await mkdtemp(join(tmpdir(), "covel-b10-cli-"));
  clean.dir(dir);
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
    [join(root, "cli/play.ts"), "--demo", "--world", mistHarbourFolder, "--language", "en", "--games", join(dir, "mh.db")],
    { cwd: root, input: "/auto 3\n/quit\n", encoding: "utf8" },
  );
  assert.equal(stopped.status, 0, stopped.stderr);
  assert.doesNotMatch(stopped.stdout, /Continue the story/);

  // CLI /auto also stops during free-text character creation step (no focus choices, holder is still official.character).
  const charDb = join(dir, "char-spec.db");
  const charSpec = spawnSync(
    process.execPath,
    [
      join(root, "cli/play.ts"),
      "--demo",
      "--world",
      mistHarbourFolder,
      "--plugins",
      "official.character,official.narrator-spectator",
      "--language",
      "en",
      "--games",
      charDb,
    ],
    { cwd: root, input: "1\n1\n/auto 1\n/quit\n", encoding: "utf8" },
  );
  assert.equal(charSpec.status, 0, charSpec.stderr);
  assert.doesNotMatch(charSpec.stdout, /Continue the story/);
  const charStore = storageSqlite(charDb);
  clean.add(() => charStore.close());
  const checkKernel = createKernel({ plugins: [charStore, modelDemo(), ...gamePlugins], texts: officialTexts });
  const charGame = await checkKernel.open("default");
  assert.equal(charGame.canChange(), false, "character still holds baton; /auto did not submit description");
  assert.doesNotMatch(JSON.stringify(charGame.steps()), /Continue the story/);

  // Web SSE views.main is null while official.character holds baton, and stays official.narrator if spectator is enabled mid-game.
  const webKernel = createKernel({ plugins: [storageSqlite(":memory:"), modelDemo(), ...gamePlugins], texts: officialTexts });
  const webServer = createWeb({ kernel: webKernel, hasModel: false, packs: findPacks() }).listen(0, "127.0.0.1");
  await once(webServer, "listening");
  clean.add(() => closeHttp(webServer));
  const base = `http://127.0.0.1:${(webServer.address() as AddressInfo).port}`;
  const readFirstViews = async (gameId: string) => {
    const ac = new AbortController();
    const res = await fetch(`${base}/games/${gameId}/events`, { method: "POST", headers: { "content-type": "application/json" }, body: "null", signal: ac.signal });
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
    let buf = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) throw new Error("stream closed before views");
        buf += value;
        const parts = buf.split("\n\n");
        buf = parts.pop()!;
        for (const p of parts) {
          if (!p.startsWith("data: ")) continue;
          const ev = JSON.parse(p.slice(6));
          if (ev.type === "views") return ev as { main: string | null; on: string[] };
        }
      }
    } finally {
      ac.abort();
    }
  };
  const midGame = await webKernel.create({
    id: "mid-spec",
    main: "official.narrator",
    plugins: ["official.narrator"],
    language: "en",
    settings: { "official.narrator": { world: "Pier." } },
  });
  await midGame.resume();
  assert.ok((await midGame.call("kernel@1/change", { on: ["official.narrator-spectator"] })).ok);
  const midViews = await readFirstViews("mid-spec");
  assert.equal(midViews.main, "official.narrator");
  assert.ok(midViews.on.includes("official.narrator-spectator"));
});

test("official.narrator-cast handles explicit empty scenes, exact-id priority and deduplication, and full multi-speaker before", async () => {
  const actorCalls: { speaker: string; sys: string; messages: Message[] }[] = [];
  const judgeInputs: string[] = [];
  let narratorCalls = 0;

  const scripted = definePlugin({ id: "test.cast-fixes", scope: "host" }).provide(model, {
    async text({ purpose, messages }) {
      if (purpose === "judge") {
        judgeInputs.push(messages.at(-1)!.text);
        return { model: "test", text: "none", toolCalls: [], usage };
      }
      if (purpose === "actor") {
        const sys = messages[0]!.text;
        const speaker = /ONLY as (.+?) in/.exec(sys)?.[1] ?? "unknown";
        actorCalls.push({ speaker, sys, messages: structuredClone(messages) });
        if (speaker === "Adam") return { model: "test", text: '"Zinnia left a lantern by the gate."', toolCalls: [], usage };
        if (speaker === "Ben") return { model: "test", text: '"Hi."', toolCalls: [], usage };
        return { model: "test", text: `"${speaker} speaks."`, toolCalls: [], usage };
      }
      narratorCalls += 1;
      return { model: "test", text: "Empty courtyard, silent wind.", toolCalls: [], usage };
    },
  });

  const makeKernel = () => createKernel({ plugins: [storageSqlite(":memory:"), scripted, ...gamePlugins], texts: officialTexts });

  // 1. Explicit empty scene (present: []) falls back to _narrator without invoking absent configured cast.
  const emptyGame = await makeKernel().create({
    id: "empty-scene",
    main: "official.narrator-cast",
    plugins: ["official.narrator-cast", "official.scene"],
    settings: {
      "official.narrator-cast": { world: "Courtyard.", cast: [{ id: "ann", name: "Ann", voice: "Quiet." }] },
      "official.scene": { places: [{ id: "yard", name: "Yard" }], cast: [{ id: "ann", name: "Ann" }], start: { place: "yard", present: [] } },
    },
  });
  await emptyGame.resume();
  assert.equal(actorCalls.length, 0);
  assert.equal(narratorCalls, 1);

  // 2. Exact id wins over alias collision (Ann has alias Bob while Bob has id "bob"); duplicate mapped actor id speaks only once.
  actorCalls.length = 0;
  const aliasGame = await makeKernel().create({
    id: "alias-scene",
    main: "official.narrator-cast",
    plugins: ["official.narrator-cast", "official.scene"],
    settings: {
      "official.narrator-cast": {
        world: "Dock.",
        maxSpeakers: 3,
        strategy: "mention",
        cast: [
          { id: "ann", name: "Ann", aliases: ["Bob"], voice: "ANN_VOICE" },
          { id: "bob", name: "Bob", voice: "BOB_VOICE" },
        ],
      },
      "official.scene": {
        places: [{ id: "dock", name: "Dock" }],
        cast: [
          { id: "ann", name: "Ann" },
          { id: "bob", name: "Bob" },
          { id: "dup", name: "Ann" },
        ],
        start: { place: "dock", present: ["ann", "bob", "dup"] },
      },
    },
  });
  await aliasGame.resume();
  assert.deepEqual(actorCalls.map((c) => c.speaker), ["Ann", "Bob"]);
  assert.match(actorCalls[0]!.sys, /ANN_VOICE/);
  assert.match(actorCalls[1]!.sys, /BOB_VOICE/);

  // 3. Full multi-speaker before reaches lore (facts@1) and bookkeeper (review@1) on the next turn.
  actorCalls.length = 0;
  judgeInputs.length = 0;
  const multiGame = await makeKernel().create({
    id: "multi-before",
    main: "official.narrator-cast",
    plugins: ["official.narrator-cast", "official.lore", "official.bookkeeper"],
    settings: {
      "official.narrator-cast": {
        world: "Gate.",
        maxSpeakers: 2,
        cast: [
          { id: "adam", name: "Adam", voice: "Talkative." },
          { id: "ben", name: "Ben", voice: "Terse." },
        ],
      },
      "official.lore": {
        entries: [{ id: "zinnia", name: "Zinnia", category: "person", about: "Keeper of the gate.", text: "ZINNIA_LORE_FACT" }],
      },
    },
  });
  await multiGame.resume();
  actorCalls.length = 0;
  judgeInputs.length = 0;
  assert.ok((await multiGame.call("main@1/respond", { text: "What next?" })).ok);
  // Lore recognized Zinnia from Adam's opening line (even though Ben spoke last!) and injected ZINNIA_LORE_FACT.
  assert.match(actorCalls[0]!.messages.at(-1)!.text, /ZINNIA_LORE_FACT/);
  // Bookkeeper judge received BOTH Adam's and Ben's lines in before.
  assert.ok(judgeInputs.length >= 1);
  assert.match(judgeInputs[0]!, /Zinnia left a lantern/);
  assert.match(judgeInputs[0]!, /Ben: "Hi\."/);

  // 4. Character ids "_narrator" and "_news" never collide with fallback narrator history or news turn boundaries.
  const sysPrompts: { purpose: string; sys: string }[] = [];
  const specialJudge: string[] = [];
  const specialModel = definePlugin({ id: "test.cast-special", scope: "host" }).provide(model, {
    async text({ purpose, messages }) {
      if (purpose === "judge") {
        specialJudge.push(messages.at(-1)!.text);
        return { model: "test", text: "none", toolCalls: [], usage };
      }
      sysPrompts.push({ purpose, sys: messages[0]!.text });
      if (purpose === "actor") {
        const who = /ONLY as (.+?) in/.exec(messages[0]!.text)?.[1] ?? "";
        return { model: "test", text: who === "Adam" ? '"Zinnia left a note."' : '"Hi."', toolCalls: [], usage };
      }
      return { model: "test", text: "Silent room.", toolCalls: [], usage };
    },
  });
  const specialKernel = createKernel({ plugins: [storageSqlite(":memory:"), specialModel, ...gamePlugins], texts: officialTexts });
  // 4a. Actor with id "_narrator" leaves scene -> empty-scene fallback uses narrator fallback prompt, NOT "ONLY as Ada".
  const gNarr = await specialKernel.create({
    id: "id-narrator",
    main: "official.narrator-cast",
    plugins: ["official.narrator-cast", "official.scene", "official.bookkeeper"],
    settings: {
      "official.narrator-cast": { world: "Hall.", cast: [{ id: "_narrator", name: "Ada", voice: "ADA_VOICE" }] },
      "official.scene": {
        places: [{ id: "hall", name: "Hall" }, { id: "vault", name: "Vault" }],
        cast: [{ id: "_narrator", name: "Ada" }],
        start: { place: "hall", present: ["_narrator"] },
      },
    },
  });
  await gNarr.resume();
  assert.equal(sysPrompts.filter((s) => s.purpose === "actor").length, 1);
  assert.match(sysPrompts[0]!.sys, /ONLY as Ada/);
  // Clear scene via scene@1/move -> fallback narrator MUST start fresh with narrator rules, never inheriting "ONLY as Ada".
  assert.ok((await gNarr.call("scene@1/move", { place: "vault", present: [] })).ok);
  sysPrompts.length = 0;
  assert.ok((await gNarr.call("main@1/respond", { text: "Look around." })).ok);
  assert.equal(sysPrompts.length, 1);
  assert.equal(sysPrompts[0]!.purpose, "narrate");
  assert.doesNotMatch(sysPrompts[0]!.sys, /ONLY as Ada|ADA_VOICE/);

  // 4b. Actor with id "_news" alongside Ben -> full multi-speaker before includes Adam's line on next turn!
  const gNews = await specialKernel.create({
    id: "id-news",
    main: "official.narrator-cast",
    plugins: ["official.narrator-cast", "official.lore", "official.bookkeeper"],
    settings: {
      "official.narrator-cast": {
        world: "Gate.",
        maxSpeakers: 2,
        cast: [
          { id: "_news", name: "Adam", voice: "Talkative." },
          { id: "ben", name: "Ben", voice: "Terse." },
        ],
      },
      "official.lore": {
        entries: [{ id: "zinnia", name: "Zinnia", category: "person", about: "Gate keeper.", text: "ZINNIA_SECRET" }],
      },
    },
  });
  await gNews.resume();
  specialJudge.length = 0;
  assert.ok((await gNews.call("main@1/respond", { text: "What happened?" })).ok);
  assert.ok(specialJudge.length >= 1);
  assert.match(specialJudge[0]!, /Zinnia left a note/, 'actor id "_news" must not truncate before');
  assert.match(specialJudge[0]!, /Ben: "Hi\."/);
});

test("CLI /auto stops after a failed follow-up step without retrying or making extra paid calls", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "covel-b13-auto-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = resolve(import.meta.dirname, "..");
  const packsDir = join(dir, "packs");
  const worldDir = join(packsDir, "check-spec");
  await mkdir(worldDir, { recursive: true });
  await writeFile(
    join(worldDir, "world.json"),
    JSON.stringify({
      title: { en: "Check Watch", zh: "\u68c0\u5b9a\u65c1\u89c2" },
      main: "official.narrator-spectator",
      plugins: ["official.narrator-spectator", "official.bookkeeper", "official.checks"],
      settings: { "official.narrator-spectator": { world: "Rusted gate." } },
    }),
  );

  const sse = (delta: object, finish: string | null = null) =>
    `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

  let reqCount = 0;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      reqCount += 1;
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { tools?: unknown[] };
      const isJudge = Array.isArray(body.tools) && body.tools.length > 0;
      if (isJudge) {
        // Trigger check@1/attempt once on Turn 1 so followUp() runs a follow-up narrate call.
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          sse({ tool_calls: [{ index: 0, id: "t1", type: "function", function: { name: "check_1_attempt", arguments: '{"what":"Pick lock","difficulty":"normal"}' } }] }) +
            sse({}, "tool_calls") +
            "data: [DONE]\n\n",
        );
        return;
      }
      if (reqCount <= 2) {
        // Call 1 = opening narrate; Call 2 = Turn 1 narrate (before judge).
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(sse({ content: "Mira tests the rusted lock." }) + sse({}, "stop") + "data: [DONE]\n\n");
        return;
      }
      // Call 3 = follow-up narrate after check -> return 401 so it fails immediately as event.type="failed".
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "follow-up down" } }));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const port = (server.address() as AddressInfo).port;
  const modelsPath = join(dir, "models.json");
  await writeFile(
    modelsPath,
    JSON.stringify({ providers: { mock: { url: `http://127.0.0.1:${port}/v1`, key: "MOCK_AUTO_KEY" } }, text: { default: "mock/m" } }),
  );

  const child = spawn(
    process.execPath,
    [join(root, "cli/play.ts"), "--packs", packsDir, "--world", "check-spec", "--language", "en", "--games", join(dir, "auto.db"), "--models", modelsPath],
    { cwd: root, env: { ...process.env, MOCK_AUTO_KEY: "sk-test" }, stdio: ["pipe", "pipe", "pipe"] },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => (stdout += String(d)));
  child.stderr.on("data", (d) => (stderr += String(d)));
  child.stdin.end("/auto 3\n/quit\n");
  const [code] = (await once(child, "close")) as [number];
  assert.equal(code, 0, stderr);
  // Expect exactly 4 requests total: opening narrate (1), Turn 1 narrate (2), Turn 1 judge (3), failed follow-up narrate (4).
  // No retry and no Turn 2 or Turn 3 requests!
  assert.equal(reqCount, 4, `expected /auto to stop immediately after failed follow-up, got ${reqCount} requests:\n${stdout}`);
});

test("shared diffFacts sends revocations once, resends cleanly after undo, and queries each facts@1 provider once per turn in narrator-cast", async () => {
  let activeFact: string | undefined = "Lantern glows pale blue at the dock.";
  let tellCount = 0;
  const userPrompts: string[] = [];

  const probeFacts = definePlugin({ id: "test.probe-facts" }).provide(facts, {
    async tell(): Promise<Record<string, string>> {
      tellCount += 1;
      return activeFact ? { "test.probe/lantern": activeFact } : {};
    },
    async check() {
      return "";
    },
  });
  const captureModel = definePlugin({ id: "test.capture-facts", scope: "host" }).provide(model, {
    async text({ messages }) {
      userPrompts.push(messages.at(-1)!.text);
      return { model: "test", text: "Quiet harbor night.", toolCalls: [], usage };
    },
  });

  // 1. All 3 smaller narrator variants: add -> revoke once -> stay quiet -> undo -> revoke again.
  for (const narratorId of ["official.narrator-dialogue", "official.narrator-gm", "official.narrator-spectator"] as const) {
    activeFact = "Lantern glows pale blue at the dock.";
    userPrompts.length = 0;
    const kernel = createKernel({ plugins: [storageSqlite(":memory:"), captureModel, probeFacts, ...gamePlugins], texts: officialTexts });
    const game = await kernel.create({
      id: `diff-${narratorId.split("-")[1]}`,
      main: narratorId,
      plugins: [narratorId, "test.probe-facts"],
      language: "en",
      settings: { [narratorId]: { world: "Mist dock." } },
    });
    await game.resume();
    assert.match(userPrompts.at(-1)!, /Lantern glows pale blue/);

    activeFact = undefined;
    await game.call("main@1/respond", { text: "Wait." });
    assert.match(userPrompts.at(-1)!, /No longer true:.*Lantern glows pale blue/);

    await game.call("main@1/respond", { text: "Wait again." });
    assert.doesNotMatch(userPrompts.at(-1)!, /No longer true:/);

    await game.call("kernel@1/undo", null);
    await game.call("kernel@1/undo", null);
    await game.call("main@1/respond", { text: "Retry wait." });
    assert.match(userPrompts.at(-1)!, /No longer true:.*Lantern glows pale blue/);
  }

  // 2. Dual-speaker narrator-cast: each facts@1 provider is queried strictly ONCE per turn despite 2 speakers.
  activeFact = "Bell tolls twice in the fog.";
  tellCount = 0;
  userPrompts.length = 0;
  const castKernel = createKernel({ plugins: [storageSqlite(":memory:"), captureModel, probeFacts, ...gamePlugins], texts: officialTexts });
  const castGame = await castKernel.create({
    id: "diff-cast",
    main: "official.narrator-cast",
    plugins: ["official.narrator-cast", "test.probe-facts"],
    language: "en",
    settings: {
      "official.narrator-cast": {
        world: "Harbor.",
        maxSpeakers: 2,
        cast: [
          { id: "a", name: "Ada", voice: "Sharp." },
          { id: "b", name: "Ben", voice: "Calm." },
        ],
      },
    },
  });
  await castGame.resume();
  assert.equal(tellCount, 1, "opening turn queries facts@1 once for both speakers");
  assert.equal(userPrompts.filter((p) => p.includes("Bell tolls twice")).length, 2);

  activeFact = undefined;
  await castGame.call("main@1/respond", { text: "Listen." });
  assert.equal(tellCount, 2, "second turn queries facts@1 once for both speakers");
  assert.equal(userPrompts.slice(-2).filter((p) => p.includes("No longer true:")).length, 2);
});
